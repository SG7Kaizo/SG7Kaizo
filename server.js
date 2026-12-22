'use strict';
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

/* ───────────── Configuración ───────────── */
const env = process.env;
for (const k of ['GOOGLE_SHEET_ID', 'APP_PIN']) {
  if (!env[k]) { console.error(`Falta la variable ${k} en el archivo .env`); process.exit(1); }
}
if (env.APP_PIN.length < 6) { console.error('APP_PIN debe tener al menos 6 caracteres'); process.exit(1); }

let credenciales;
try {
  if (env.GOOGLE_CREDENTIALS_FILE) {
    const j = JSON.parse(fs.readFileSync(path.resolve(env.GOOGLE_CREDENTIALS_FILE), 'utf8'));
    credenciales = { email: j.client_email, key: j.private_key };
  } else {
    credenciales = { email: env.GOOGLE_CLIENT_EMAIL, key: (env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n') };
  }
} catch (e) {
  console.error('No pude leer el archivo de credenciales de Google:', e.message);
  console.error('Revisa GOOGLE_CREDENTIALS_FILE en .env y que el archivo esté en esa ruta.');
  process.exit(1);
}
if (!credenciales.email || !credenciales.key) {
  console.error('Faltan las credenciales de Google (client_email / private_key).');
  process.exit(1);
}

const SHEET_ID = env.GOOGLE_SHEET_ID;
const SHEETS = env.SHEETS_BASE || 'https://sheets.googleapis.com/v4';
const TOKEN_URL = env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const PORT = env.PORT || 3000;
const TZ = env.TIMEZONE || 'America/Managua';

const HOJA_CLIENTES = 'Cliente';
const HOJA_VISITAS = 'Visitas';
const FILA_INICIO = 5;          // primera fila de datos (los encabezados están en la 4)
const FILA_MAX = 10000;         // hasta dónde se lee
const CACHE_MS = 15000;         // los datos se vuelven a leer de la hoja cada 15 s

/* ───────────── Utilidades ───────────── */
class HttpError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const norm = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
const wrap = fn => (req, res, next) => fn(req, res, next).catch(next);
const txt = s => (s === '' || s == null ? '' : "'" + s);   // el apóstrofe fuerza texto en Sheets (no se guarda)

function hoyISO() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function serialToISO(v) {
  if (typeof v === 'number') return new Date(Math.floor(v - 25569) * 86400000).toISOString().slice(0, 10);
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  return '';
}
function fechaValida(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || '')) return false;
  const d = new Date(iso + 'T00:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0, 10) === iso;
}
const siguienteNumero = items => items.reduce((mx, x) => Math.max(mx, Number((x.id.match(/(\d+)$/) || [])[1]) || 0), 0) + 1;
const limpiarNombre = s => String(s ?? '').replace(/[^\p{L}\p{N}\s.'’\-&()\/,]/gu, '').replace(/^[\-\s]+/, '').replace(/\s+/g, ' ').trim().slice(0, 80).toLocaleUpperCase('es');

/* ───────────── Google Sheets ───────────── */
let token = { value: null, exp: 0 };
async function getToken() {
  if (token.value && Date.now() < token.exp - 60000) return token.value;
  const b64u = b => Buffer.from(b).toString('base64url');
  const iat = Math.floor(Date.now() / 1000);
  const base = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' +
    b64u(JSON.stringify({ iss: credenciales.email, scope: 'https://www.googleapis.com/auth/spreadsheets', aud: TOKEN_URL, iat, exp: iat + 3600 }));
  let firma;
  try { firma = crypto.createSign('RSA-SHA256').update(base).sign(credenciales.key).toString('base64url'); }
  catch (e) { throw new Error('La clave privada de Google no es válida. Revisa tu archivo credenciales.json.'); }
  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${base}.${firma}` })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Google rechazó las credenciales: ' + (j.error_description || j.error || r.status));
  token = { value: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return token.value;
}

function traducir(status, msg) {
  if (status === 403 && /has not been used|disabled|SERVICE_DISABLED/i.test(msg)) return 'Falta habilitar Google Sheets API en tu proyecto de Google Cloud.';
  if (status === 403) return `Google no deja entrar a la hoja. Compártela como Editor con: ${credenciales.email}`;
  if (status === 404) return 'No se encontró la hoja de cálculo. Revisa GOOGLE_SHEET_ID en .env.';
  if (status === 400 && /Unable to parse range/i.test(msg)) return `No se encontró una pestaña llamada "${HOJA_CLIENTES}" o "${HOJA_VISITAS}". No cambies esos nombres.`;
  return `Error de Google Sheets (${status}): ${msg}`;
}

async function sheets(method, url, body, intento = 0) {
  const r = await fetch(SHEETS + url, {
    method,
    headers: { Authorization: `Bearer ${await getToken()}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  if ([429, 500, 502, 503, 504].includes(r.status) && intento < 3) {
    await sleep((Number(r.headers.get('retry-after')) || 1 + intento * 2) * 1000);
    return sheets(method, url, body, intento + 1);
  }
  const texto = await r.text();
  let j = {}; try { j = JSON.parse(texto); } catch { /* vacío */ }
  if (!r.ok) {
    const msg = j.error?.message || texto.slice(0, 200);
    console.error('Google error', r.status, msg);
    const e = new Error(traducir(r.status, msg));
    e.grid = r.status === 400 && /exceeds grid limits/i.test(msg);
    throw e;
  }
  return j;
}

const enc = encodeURIComponent;
async function leer(hoja, desde, hasta) {
  const rango = enc(`${hoja}!${desde}${FILA_INICIO}:${hasta}${FILA_MAX}`);
  const j = await sheets('GET', `/spreadsheets/${SHEET_ID}/values/${rango}?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER`);
  return j.values || [];
}

async function ampliarFilas(hoja, n) {
  const meta = await sheets('GET', `/spreadsheets/${SHEET_ID}?fields=sheets.properties(sheetId,title)`);
  const h = (meta.sheets || []).find(s => s.properties.title === hoja);
  if (!h) throw new Error(`No se encontró la pestaña ${hoja}`);
  await sheets('POST', `/spreadsheets/${SHEET_ID}:batchUpdate`, {
    requests: [{ appendDimension: { sheetId: h.properties.sheetId, dimension: 'ROWS', length: n } }]
  });
}

async function escribir(hoja, dir, fila) {
  const rango = `${hoja}!${dir}`;
  const url = `/spreadsheets/${SHEET_ID}/values/${enc(rango)}?valueInputOption=USER_ENTERED`;
  const body = { range: rango, majorDimension: 'ROWS', values: [fila] };
  try { await sheets('PUT', url, body); }
  catch (e) {
    if (!e.grid) throw e;
    await ampliarFilas(hoja, 500);   // la hoja se quedó sin filas: se agregan automáticamente
    await sheets('PUT', url, body);
  }
}

/* ───────────── Datos (con caché corta) ───────────── */
let cache = { datos: null, ts: 0 };
const invalidar = () => { cache.ts = 0; };

async function cargar(forzar = false) {
  if (!forzar && cache.datos && Date.now() - cache.ts < CACHE_MS) return cache.datos;

  const filasC = await leer(HOJA_CLIENTES, 'A', 'D');
  const filasV = await leer(HOJA_VISITAS, 'A', 'F');

  const clientes = []; let ultimaFilaCliente = FILA_INICIO - 1;
  filasC.forEach((r, i) => {
    const id = String(r[0] ?? '').trim();
    if (!id) return;
    ultimaFilaCliente = FILA_INICIO + i;
    clientes.push({ fila: FILA_INICIO + i, id, nombre: String(r[1] ?? '').trim(), telefono: String(r[2] ?? '').trim(), fechaRegistro: serialToISO(r[3]) });
  });

  const visitas = []; let ultimaFilaVisita = FILA_INICIO - 1;
  const stats = new Map();
  filasV.forEach((r, i) => {
    const id = String(r[0] ?? '').trim();
    if (!id) return;
    ultimaFilaVisita = FILA_INICIO + i;
    const v = { fila: FILA_INICIO + i, id, clienteId: String(r[1] ?? '').trim(), fecha: serialToISO(r[3]), servicio: String(r[4] ?? '').trim(), monto: typeof r[5] === 'number' ? r[5] : null };
    visitas.push(v);
    const s = stats.get(v.clienteId) || { totalVisitas: 0, totalPagado: 0, ultimaVisita: null };
    s.totalVisitas++; s.totalPagado += v.monto || 0;
    if (v.fecha && (!s.ultimaVisita || v.fecha > s.ultimaVisita)) s.ultimaVisita = v.fecha;
    stats.set(v.clienteId, s);
  });

  for (const c of clientes) Object.assign(c, stats.get(c.id) || { totalVisitas: 0, totalPagado: 0, ultimaVisita: null });

  cache = { datos: { clientes, visitas, ultimaFilaCliente, ultimaFilaVisita }, ts: Date.now() };
  return cache.datos;
}

/* Un solo guardado a la vez, para que dos celulares no pisen la misma fila */
let cola = Promise.resolve();
function exclusivo(fn) {
  const p = cola.then(() => fn());
  cola = p.catch(() => { });
  return p;
}

/* ───────────── Escrituras ───────────── */
async function escribirVisita(d, clienteId, fechaISO, servicio, monto) {
  const fila = d.ultimaFilaVisita + 1;
  const id = 'VIS-' + String(siguienteNumero(d.visitas)).padStart(5, '0');
  const nombreRef = `=IF(B${fila}="","",IFERROR(VLOOKUP(B${fila},Cliente!$A$5:$B$5000,2,FALSE),"Cliente no encontrado"))`;
  await escribir(HOJA_VISITAS, `A${fila}:F${fila}`, [id, clienteId, nombreRef, fechaISO, txt(servicio), monto ?? '']);
  return { id, clienteId, fecha: fechaISO, servicio, monto: monto ?? null };
}

/* ───────────── Seguridad (PIN) ───────────── */
const fallos = new Map();
function auth(req, res, next) {
  const f = fallos.get(req.ip) || { n: 0, hasta: 0 };
  if (f.hasta > Date.now()) return res.status(429).json({ error: 'Demasiados intentos. Espera unos minutos.' });
  const h = s => crypto.createHash('sha256').update(String(s)).digest();
  if (crypto.timingSafeEqual(h(req.get('x-pin') || ''), h(env.APP_PIN))) { fallos.delete(req.ip); return next(); }
  f.n++; if (f.n >= 8) { f.hasta = Date.now() + 15 * 60000; f.n = 0; }
  fallos.set(req.ip, f);
  res.status(401).json({ error: 'PIN incorrecto' });
}

/* ───────────── API ───────────── */
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '50kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/salud', (req, res) => res.json({ ok: true }));
app.use('/api', auth);
app.post('/api/login', (req, res) => res.json({ ok: true }));

// Comprueba la conexión con Google Sheets y dice qué falla
app.get('/api/diagnostico', wrap(async (req, res) => {
  const d = await cargar(true);
  res.json({ ok: true, cuentaDeServicio: credenciales.email, clientes: d.clientes.length, visitas: d.visitas.length });
}));

// Buscar clientes por nombre, teléfono o ID
app.get('/api/clientes', wrap(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json({ clientes: [], total: 0 });
  const { clientes } = await cargar();
  const nq = norm(q);
  const terminos = nq.split(' ');
  const digitos = q.replace(/\D/g, '');
  const hallados = clientes.filter(c => {
    const n = norm(c.nombre);
    if (terminos.every(t => n.includes(t))) return true;
    if (c.id.toUpperCase().includes(nq)) return true;
    return digitos.length >= 3 && c.telefono.replace(/\D/g, '').includes(digitos);
  });
  hallados.sort((a, b) => (norm(b.nombre).startsWith(nq) - norm(a.nombre).startsWith(nq)) || a.nombre.localeCompare(b.nombre, 'es'));
  res.json({ clientes: hallados.slice(0, 30), total: hallados.length });
}));

// Un cliente con su historial de visitas
app.get('/api/clientes/:id', wrap(async (req, res) => {
  const d = await cargar();
  const id = req.params.id.toUpperCase();
  const cliente = d.clientes.find(c => c.id.toUpperCase() === id);
  if (!cliente) throw new HttpError(404, 'Cliente no encontrado');
  const visitas = d.visitas.filter(v => v.clienteId === cliente.id)
    .sort((a, b) => b.fecha.localeCompare(a.fecha) || b.fila - a.fila);
  res.json({ cliente, visitas });
}));

// Registrar cliente nuevo (opcionalmente con su visita de hoy)
app.post('/api/clientes', wrap(async (req, res) => {
  const nombre = limpiarNombre(req.body.nombre);
  if (nombre.length < 3) throw new HttpError(400, 'Escribe el nombre del cliente (mínimo 3 letras).');
  const telefono = String(req.body.telefono || '').replace(/[^\d+\-\s]/g, '').trim().slice(0, 20);

  const resultado = await exclusivo(async () => {
    const d = await cargar(true);
    if (!req.body.force) {
      const existente = d.clientes.find(c => norm(c.nombre) === norm(nombre));
      if (existente) throw new HttpError(409, 'Ya existe un cliente con ese nombre.', { codigo: 'CLIENTE_EXISTE', existente });
    }
    const fila = d.ultimaFilaCliente + 1;
    const id = 'CLI-' + String(siguienteNumero(d.clientes)).padStart(4, '0');
    const hoy = hoyISO();
    await escribir(HOJA_CLIENTES, `A${fila}:F${fila}`, [
      id, txt(nombre), txt(telefono), hoy,
      `=COUNTIF(Visitas!$B$5:$B$10000,A${fila})`,
      `=SUMIF(Visitas!$B$5:$B$10000,A${fila},Visitas!$F$5:$F$10000)`
    ]);
    const visita = req.body.registrarVisita ? await escribirVisita(d, id, hoy, 'Corte', null) : null;
    invalidar();
    return { cliente: { id, nombre, telefono, fechaRegistro: hoy }, visita };
  });
  res.status(201).json(resultado);
}));

// Agregar una visita a un cliente
app.post('/api/clientes/:id/visitas', wrap(async (req, res) => {
  const hoy = hoyISO();
  const fecha = req.body.fecha || hoy;
  if (!fechaValida(fecha)) throw new HttpError(400, 'Fecha inválida.');
  if (fecha > hoy) throw new HttpError(400, 'La fecha no puede ser futura.');
  const servicio = String(req.body.servicio || 'Corte').replace(/^[=+\-@\s]+/, '').trim().slice(0, 60) || 'Corte';
  let monto = null;
  if (req.body.monto !== undefined && req.body.monto !== null && req.body.monto !== '') {
    monto = Number(req.body.monto);
    if (!isFinite(monto) || monto < 0) throw new HttpError(400, 'Monto inválido.');
  }

  const visita = await exclusivo(async () => {
    const d = await cargar(true);
    const cliente = d.clientes.find(c => c.id.toUpperCase() === req.params.id.toUpperCase());
    if (!cliente) throw new HttpError(404, 'Cliente no encontrado');
    if (!req.body.force && d.visitas.some(v => v.clienteId === cliente.id && v.fecha === fecha)) {
      throw new HttpError(409, 'Este cliente ya tiene una visita registrada en esa fecha.', { codigo: 'VISITA_DUPLICADA' });
    }
    const v = await escribirVisita(d, cliente.id, fecha, servicio, monto);
    invalidar();
    return v;
  });
  res.status(201).json({ visita });
}));

app.use('/api', (req, res) => res.status(404).json({ error: 'Ruta no encontrada' }));
app.use((err, req, res, next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...err.extra });
  console.error(err);
  res.status(500).json({ error: err.message || 'Error interno' });
});

app.listen(PORT, () => console.log(`Servidor listo en http://localhost:${PORT}`));
