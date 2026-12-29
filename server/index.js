import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as store from './store.js';
import * as mail from './mail.js';
import { passwordEmail } from './mail-templates.js';
import { appBase } from '../shared/envs.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 4174);
const DIST = resolve(process.env.DIST_DIR ?? resolve(HERE, '../dist'));
const APPS_FILE = process.env.APPS_FILE ?? '/home/mbriseno/webhook-central/apps.json';
const LOGS_DIR = resolve(process.env.LOGS_DIR ?? '/home/mbriseno/webhook-central/logs');
const COOKIE = 'wc_session';

// Apagar/encender y refrescar dev pasan por aquí: el navegador nunca ve el token de esos hooks.
// Se lee en cada llamada del mismo archivo que valida power.sh/refresh.sh, así que rotarlo no requiere reiniciar.
const WEBHOOK_URL = process.env.WEBHOOK_URL ?? 'http://172.10.30.15:8090';
const POWER_TOKEN_FILE = process.env.POWER_TOKEN_FILE ?? resolve(dirname(APPS_FILE), '.power_token');
const POWER_PROTECTED = ['webhook-listener', 'webhook-central-ui']; // mismo filtro que power.sh
const HOOK_PATH = /^\/hooks\/[\w.-]+$/;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon',
};


function send(res, status, body, headers = {}) {
  const isJson = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

function cookieToken(req) {
  const m = (req.headers.cookie ?? '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]+)`));
  return m?.[1] ?? null;
}

const setCookie = (token, maxAgeS) =>
  `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}`;

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw new Error('Body demasiado grande');
  }
  return raw ? JSON.parse(raw) : {};
}

// Estado HTTP de cada falla del servicio de correo (el texto ya viene listo para la persona en MailError.message)
const MAIL_STATUS = {
  bad_recipient: 400,
  not_configured: 503, bad_config: 503, insecure_url: 503,
  auth: 502, rejected: 502, network: 502,
  timeout: 504,
};

// Usuarios a los que ya se les está mandando su contraseña: un doble clic (o dos pestañas) no manda dos correos
const sendingTo = new Set();

// Freno básico a fuerza bruta: 8 intentos fallidos por IP cada 10 min
const failures = new Map();
function tooManyFailures(ip) {
  const now = Date.now();
  const recent = (failures.get(ip) ?? []).filter((t) => now - t < 600_000);
  failures.set(ip, recent);
  return recent.length >= 8;
}

async function allowedApps(user) {
  const apps = JSON.parse(await readFile(APPS_FILE, 'utf8'));
  return apps.filter((a) => user.role === 'superadmin' || a.owner?.toLowerCase() === user.username.toLowerCase());
}

// Instancia -> proyecto, para las apps que ve este usuario (el proyecto de cada una es el de su app base)
async function projectsFor(user) {
  const map = store.projectMap();
  const out = {};
  for (const { id } of await allowedApps(user)) {
    const name = map[appBase(id)];
    if (name) out[id] = name;
  }
  return out;
}

async function powerToken() {
  if (process.env.POWER_TOKEN) return process.env.POWER_TOKEN.trim();
  try { return (await readFile(POWER_TOKEN_FILE, 'utf8')).trim(); } catch { return ''; }
}

// Llama a un hook protegido agregando el token y devuelve su respuesta tal cual (status + JSON)
async function callProtectedHook(res, hookPath, params) {
  const token = await powerToken();
  if (!token) return send(res, 503, { error: 'Token del hook no configurado en el servidor' });
  const qs = new URLSearchParams({ ...params, token });
  let r;
  try {
    r = await fetch(`${WEBHOOK_URL}${hookPath}?${qs}`, { method: 'POST', signal: AbortSignal.timeout(60_000) });
  } catch {
    return send(res, 502, { error: 'No se pudo contactar al webhook' });
  }
  const data = await r.json().catch(() => null);
  return send(res, data ? r.status : 502, data ?? { error: `El webhook respondió HTTP ${r.status}` });
}

async function handleApi(req, res, url) {
  const path = url.pathname;
  const ip = req.socket.remoteAddress;

  if (path === '/api/login' && req.method === 'POST') {
    if (tooManyFailures(ip)) return send(res, 429, { error: 'Demasiados intentos, espera unos minutos' });
    const { username, password } = await readBody(req);
    const user = typeof username === 'string' && typeof password === 'string' && store.authenticate(username, password);
    if (!user) {
      failures.get(ip).push(Date.now());
      return send(res, 401, { error: 'Usuario o contraseña incorrectos' });
    }
    const { token, maxAgeS } = store.createSession(user.username);
    return send(res, 200, { user: store.publicUser(user) }, { 'Set-Cookie': setCookie(token, maxAgeS) });
  }

  const token = cookieToken(req);
  const user = store.userForSession(token);

  if (path === '/api/logout' && req.method === 'POST') {
    if (token) store.destroySession(token);
    return send(res, 200, { ok: true }, { 'Set-Cookie': setCookie('', 0) });
  }

  if (!user) return send(res, 401, { error: 'No autenticado' });

  if (path === '/api/me') return send(res, 200, { user: store.publicUser(user) });

  if (path === '/api/password' && req.method === 'POST') {
    const { current, next } = await readBody(req);
    try {
      store.changePassword(user.username, current, next, token);
      return send(res, 200, { user: store.publicUser(store.userForSession(token)) });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }

  // Con contraseña temporal solo se puede cambiarla (o salir)
  if (user.must_change) return send(res, 403, { error: 'Debes cambiar tu contraseña', must_change: true });

  if (path === '/api/apps') return send(res, 200, await allowedApps(user));

  // Proyecto de cada app: todos lo leen (solo de sus apps); solo el superadmin lo cambia.
  // Se guarda por app y aquí se reparte a cada instancia: Dev, Staging y Prod siempre dicen lo mismo.
  if (path === '/api/projects' && req.method === 'GET') return send(res, 200, await projectsFor(user));
  if (path === '/api/projects/rename' && req.method === 'POST') {
    if (user.role !== 'superadmin') return send(res, 403, { error: 'Solo superadmin' });
    const { from, to } = await readBody(req);
    try {
      const { project, apps } = store.renameProject(String(from ?? ''), to);
      console.log(`Proyecto ${from} → ${project} (${apps.length} apps) · por ${user.username}`);
      return send(res, 200, { ok: true, project, map: await projectsFor(user) });
    } catch (e) {
      return send(res, /no encontrado/.test(e.message) ? 404 : 400, { error: e.message });
    }
  }
  const projMatch = path.match(/^\/api\/projects\/([^/]+)$/);
  if (projMatch && req.method === 'PUT') {
    if (user.role !== 'superadmin') return send(res, 403, { error: 'Solo superadmin' });
    const appId = decodeURIComponent(projMatch[1]);
    if (!(await allowedApps(user)).some((a) => a.id === appId)) return send(res, 404, { error: 'App no encontrada' });
    const { project } = await readBody(req);
    try {
      const saved = store.setProject(appId, project);
      console.log(`Proyecto de ${appBase(appId)} (todos sus ambientes) → ${saved || '(sin proyecto)'} · por ${user.username}`);
      return send(res, 200, { ok: true, project: saved, map: await projectsFor(user) });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }

  if (path === '/api/power' || path === '/api/refresh') {
    if (user.role !== 'superadmin') return send(res, 403, { error: 'Solo superadmin' });
    if (path === '/api/power' && req.method === 'GET') return send(res, 200, { enabled: !!(await powerToken()) });
    if (req.method !== 'POST') return send(res, 405, { error: 'Método no permitido' });
    const { id, action, mode } = await readBody(req);
    const app = (await allowedApps(user)).find((a) => a.id === id);
    if (!app) return send(res, 404, { error: 'App no encontrada' });

    if (path === '/api/power') {
      if (action !== 'stop' && action !== 'start') return send(res, 400, { error: 'Acción inválida' });
      if ((!app.pm2_name && app.docker !== true) || POWER_PROTECTED.includes(app.pm2_name)) return send(res, 400, { error: 'Esta app no se apaga desde aquí' });
      console.log(`Power ${action} ${app.id} · por ${user.username}`);
      return callProtectedHook(res, '/hooks/power', { action, id: app.id });
    }

    if (app.env !== 'dev') return send(res, 400, { error: 'Solo las apps de dev se refrescan' });
    const hook = mode === 'deshacer' ? app.refresh_undo_url : app.refresh_url;
    if (typeof hook !== 'string' || !HOOK_PATH.test(hook)) return send(res, 400, { error: 'Esta app no tiene esa acción' });
    console.log(`Refresh (${mode === 'deshacer' ? 'deshacer' : 'refrescar'}) ${app.id} · por ${user.username}`);
    return callProtectedHook(res, hook, {});
  }

  if (path === '/api/deploys') {
    const ids = new Set((await allowedApps(user)).map((a) => a.id));
    let text = '';
    try { text = await readFile(resolve(LOGS_DIR, 'deploys.jsonl'), 'utf8'); } catch { return send(res, 404, 'sin logs'); }
    const lines = text.split('\n').filter((l) => {
      try { return ids.has(JSON.parse(l).app); } catch { return false; }
    });
    return send(res, 200, lines.join('\n'));
  }

  if (path.startsWith('/api/logs/')) {
    const file = resolve(LOGS_DIR, decodeURIComponent(path.slice('/api/logs/'.length)));
    const rel = file.slice(LOGS_DIR.length + 1);
    const appId = rel.split(sep)[0];
    if (!file.startsWith(LOGS_DIR + sep) || !(await allowedApps(user)).some((a) => a.id === appId)) {
      return send(res, 403, { error: 'Sin acceso' });
    }
    try { return send(res, 200, await readFile(file, 'utf8')); } catch { return send(res, 404, 'no encontrado'); }
  }

  if (path.startsWith('/api/users')) {
    if (user.role !== 'superadmin') return send(res, 403, { error: 'Solo superadmin' });
    const name = decodeURIComponent(path.slice('/api/users/'.length));
    try {
      if (path === '/api/users' && req.method === 'GET') {
        const mailEnabled = mail.isConfigured(); // la UI enciende o apaga el botón de correo con esto
        return send(res, 200, store.listUsers().map((u) => ({ ...u, mail_enabled: mailEnabled })));
      }
      const sendMatch = path.match(/^\/api\/users\/([^/]+)\/send-password$/);
      if (sendMatch && req.method === 'POST') {
        const { channel } = await readBody(req);
        if (channel !== 'email') return send(res, 400, { error: 'Canal no soportado' });
        const target = store.tempCredentials(decodeURIComponent(sendMatch[1]));
        if (sendingTo.has(target.username)) return send(res, 409, { error: 'Ya se está enviando la contraseña de este usuario' });
        sendingTo.add(target.username);
        try {
          const { subject, html } = passwordEmail({ username: target.username, password: target.password, appUrl: mail.readConfig().appUrl });
          const via = await mail.sendMail({ to: target.email, subject, html });
          // Nunca el cuerpo: ahí va la contraseña. Quién lo pidió y a dónde fue es lo que sirve para diagnosticar.
          console.log(`Correo enviado a ${target.email} · ${subject} · ${via} · pedido por ${user.username}`);
          return send(res, 200, { ok: true, email: target.email });
        } catch (e) {
          if (!(e instanceof mail.MailError)) throw e;
          console.error(`Correo NO enviado a ${target.email} (${e.code}): ${e.message} · pedido por ${user.username}`);
          return send(res, MAIL_STATUS[e.code] ?? 502, { error: e.message });
        } finally {
          sendingTo.delete(target.username);
        }
      }
      if (path === '/api/users' && req.method === 'POST') {
        return send(res, 201, { ok: true, temp_password: store.createUser(await readBody(req)) });
      }
      if (name && req.method === 'PATCH') {
        return send(res, 200, { ok: true, temp_password: store.updateUser(name, await readBody(req)) });
      }
      if (name && req.method === 'DELETE') { store.deleteUser(name); return send(res, 200, { ok: true }); }
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }

  return send(res, 404, { error: 'No encontrado' });
}

async function handleStatic(res, url) {
  let file = resolve(DIST, '.' + decodeURIComponent(url.pathname));
  if (file !== DIST && !file.startsWith(DIST + sep)) return send(res, 403, 'prohibido');
  let data;
  // apps.json y logs viejos pueden seguir como symlinks en dist/ (build previo): nunca servirlos sin auth
  const sensitive = /^\/(apps\.json|logs)(\/|$)/.test(url.pathname);
  try {
    if (sensitive) throw new Error('bloqueado');
    data = await readFile(file);
  } catch {
    file = resolve(DIST, 'index.html'); // fallback SPA
    data = await readFile(file);
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
  res.end(data);
}

// Una sola vez: el proyecto pasa de guardarse por instancia a guardarse por app. Donde los ambientes
// no coincidían manda Dev; lo descartado queda aquí en el log (y el mapa viejo en projects_legacy).
for (const c of store.migrateProjects()) {
  console.log(`Proyecto unificado: ${c.id} decía "${c.dropped}", queda "${c.kept}" como ${c.from} (regla: manda Dev)`);
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return await handleStatic(res, url);
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'Error interno' });
  }
}).listen(PORT, () => console.log(`webhook-central-ui en :${PORT}`));
