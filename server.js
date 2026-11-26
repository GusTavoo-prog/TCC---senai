const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const readline = require("node:readline/promises");

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8000);
const HTML_FILE = "Conferencia Mercado Freitas.html";
const HTML_PATH = path.join(__dirname, HTML_FILE);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
const DB_PATH = path.join(DATA_DIR, "store.json");
const SERVER_URL = `http://${HOST}:${PORT}/`;
const COOKIE_NAME = "recebecerto_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const sessions = new Map();
const loginAttempts = new Map();
const cookieSecure = process.env.COOKIE_SECURE === "1" || process.env.NODE_ENV === "production";

let db;

function emptyDb() {
  return {
    revision: 0,
    state: { h: [], who: "", nfs: [], cat: [] },
    users: [],
    audit: [],
  };
}

function readDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_PATH)) return emptyDb();
  const parsed = JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
  if (!parsed || !Array.isArray(parsed.users) || !parsed.state) {
    throw new Error(`O arquivo de dados está inválido: ${DB_PATH}`);
  }
  const state = normalizeState(parsed.state);
  if (!validState(state)) throw new Error(`Os dados do sistema estão inválidos: ${DB_PATH}`);
  return {
    revision: Number.isInteger(parsed.revision) ? parsed.revision : 0,
    state,
    users: parsed.users,
    audit: Array.isArray(parsed.audit) ? parsed.audit.slice(-1000) : [],
  };
}

function normalizeState(state) {
  return {
    h: Array.isArray(state.h) ? state.h : [],
    who: typeof state.who === "string" ? state.who : "",
    nfs: Array.isArray(state.nfs) ? state.nfs : [],
    cat: Array.isArray(state.cat) ? state.cat : [],
  };
}

function writeDb() {
  const temporary = `${DB_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(db), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, DB_PATH);
}

function hashPassword(password, salt = crypto.randomBytes(16)) {
  return {
    salt: salt.toString("hex"),
    hash: crypto.scryptSync(password, salt, 64).toString("hex"),
  };
}

function verifyPassword(password, user) {
  const actual = crypto.scryptSync(password, Buffer.from(user.salt, "hex"), 64);
  const expected = Buffer.from(user.hash, "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function validPassword(password) {
  return typeof password === "string" && password.length >= 12 && password.length <= 256;
}

async function setupAdmin() {
  db = readDb();
  if (db.users.some((user) => user.role === "admin")) {
    console.log("A conta de gerente já está configurada.");
    return;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (!process.stdin.isTTY && (!process.env.RECEBE_ADMIN_USERNAME || !process.env.RECEBE_ADMIN_PASSWORD)) {
      throw new Error("Configure RECEBE_ADMIN_USERNAME e RECEBE_ADMIN_PASSWORD para criar o gerente sem terminal interativo.");
    }
    const username = (process.env.RECEBE_ADMIN_USERNAME || await rl.question("Usuário do gerente (ex.: gerente): ")).trim();
    let password = process.env.RECEBE_ADMIN_PASSWORD;
    if (!password) {
      password = await rl.question("Crie uma senha com pelo menos 12 caracteres: ");
      const confirmation = await rl.question("Confirme a senha: ");
      if (password !== confirmation) throw new Error("As senhas não conferem.");
    }
    if (!/^[\p{L}\p{N}._-]{3,40}$/u.test(username)) {
      throw new Error("O usuário deve ter de 3 a 40 letras, números, ponto, hífen ou sublinhado.");
    }
    if (!validPassword(password)) throw new Error("A senha deve ter entre 12 e 256 caracteres.");
    const credentials = hashPassword(password);
    db.users.push({ username, displayName: "Gerente", role: "admin", ...credentials, createdAt: new Date().toISOString() });
    writeDb();
    console.log("Conta de gerente criada. Guarde a senha em local seguro.");
  } finally {
    rl.close();
  }
}

function json(response, status, value, headers = {}) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  response.end(JSON.stringify(value));
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("A solicitação excede o limite permitido."), { status: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(Object.assign(new Error("JSON inválido."), { status: 400 }));
      }
    });
    request.on("error", reject);
  });
}

function cookies(request) {
  return Object.fromEntries((request.headers.cookie || "").split(";").map((part) => {
    const index = part.indexOf("=");
    return index < 0 ? ["", ""] : [part.slice(0, index).trim(), part.slice(index + 1).trim()];
  }));
}

function getSession(request) {
  const token = cookies(request)[COOKIE_NAME];
  const session = token && sessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  session.expiresAt = Date.now() + SESSION_TTL_MS;
  return session;
}

function cookie(token, maxAge) {
  return `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${cookieSecure ? "; Secure" : ""}`;
}

function sameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return false;
  const forwardedHost = process.env.TRUST_PROXY === "1" && request.headers["x-forwarded-host"];
  const host = forwardedHost || request.headers.host;
  const forwardedProto = process.env.TRUST_PROXY === "1" && request.headers["x-forwarded-proto"];
  const protocol = forwardedProto || (request.socket.encrypted ? "https" : "http");
  try {
    const source = new URL(origin);
    return source.host === host && source.protocol === `${String(protocol).split(",")[0].trim()}:`;
  } catch {
    return false;
  }
}

function auditEntry(user, action) {
  db.audit.unshift({ at: new Date().toISOString(), username: user.username, name: user.displayName, action });
  db.audit = db.audit.slice(0, 1000);
}

function describeStateChange(before, after) {
  if (JSON.stringify(before.h) !== JSON.stringify(after.h)) {
    if (after.h.length === before.h.length + 1 && after.h[0]) {
      return `Finalizou a conferência da NF ${String(after.h[0].nf).slice(0, 40)}.`;
    }
    if (after.h.length === 0 && before.h.length > 0) return "Apagou o histórico de conferências.";
    if (onlyLabelChanges(before.h, after.h)) return "Atualizou etiquetas de conferência.";
    return "Atualizou o histórico de conferências.";
  }
  if (JSON.stringify(before.nfs) !== JSON.stringify(after.nfs)) return "Atualizou o cadastro de notas fiscais.";
  if (JSON.stringify(before.cat) !== JSON.stringify(after.cat)) return "Atualizou o catálogo de produtos.";
  return "Atualizou dados de conferência.";
}

function validState(state, allowRedactedInvoices = false) {
  if (!state || !Array.isArray(state.h) || !Array.isArray(state.nfs) || !Array.isArray(state.cat) ||
      typeof state.who !== "string" || state.h.length > 20000 || state.nfs.length > 20000 || state.cat.length > 50000 ||
      Buffer.byteLength(JSON.stringify(state), "utf8") > MAX_BODY_BYTES) return false;
  if (!state.cat.every((product) => product && typeof product.c === "string" && product.c.length <= 100 &&
      typeof product.n === "string" && product.n.length <= 300 && Number.isInteger(product.s) && product.s > 0)) return false;
  if (!state.nfs.every((invoice) => invoice && typeof invoice.id === "string" && invoice.id.length <= 80 &&
      typeof invoice.f === "string" && invoice.f.length <= 300 && Array.isArray(invoice.it) &&
      invoice.it.length > 0 && invoice.it.every((item) => Array.isArray(item) && typeof item[0] === "string" &&
        (allowRedactedInvoices && item.length === 1 || item.length === 2 && Number.isInteger(item[1]) && item[1] > 0)))) return false;
  return state.h.every((entry) => entry && Number.isFinite(entry.id) && typeof entry.nf === "string" &&
    typeof entry.f === "string" && typeof entry.who === "string" && Number.isFinite(Date.parse(entry.at)) &&
    Number.isInteger(entry.dur) && entry.dur >= 0 && Array.isArray(entry.res) && Array.isArray(entry.recs) &&
    entry.res.every((row) => row && typeof row.c === "string" && Number.isInteger(row.e) &&
      Number.isInteger(row.t) && Number.isInteger(row.a) && typeof row.ok === "boolean") &&
    entry.recs.every((record) => record && typeof record.c === "string" && Number.isInteger(record.q) &&
      record.q > 0 && ["ok", "av"].includes(record.cond) && /^\d{4}-\d{2}-\d{2}$/.test(record.v) &&
      Number.isInteger(record.d) && ["r", "a", "g"].includes(record.k) && (record.ap === 0 || record.ap === 1)) &&
    (entry.occ === null || (entry.occ && typeof entry.occ.who === "string" && typeof entry.occ.obs === "string")));
}

function publicState(state, role) {
  if (role === "admin") return state;
  return {
    ...state,
    nfs: state.nfs.map((invoice) => ({
      ...invoice,
      it: invoice.it.map(([code]) => [code]),
    })),
  };
}

function calculateResult(invoice, records) {
  if (!Array.isArray(records) || records.length > 50000) return null;
  const totals = new Map();
  const damaged = new Map();
  for (const record of records) {
    if (!record || typeof record.c !== "string" || !Number.isInteger(record.q) || record.q < 1 ||
        !["ok", "av"].includes(record.cond) || !/^\d{4}-\d{2}-\d{2}$/.test(record.v)) return null;
    totals.set(record.c, (totals.get(record.c) || 0) + record.q);
    if (record.cond === "av") damaged.set(record.c, (damaged.get(record.c) || 0) + record.q);
  }
  const rows = invoice.it.map(([code, expected]) => {
    const total = totals.get(code) || 0;
    const avariadas = damaged.get(code) || 0;
    return { c: code, e: expected, t: total, a: avariadas, ok: total === expected && !avariadas };
  });
  for (const [code, total] of totals) {
    if (!invoice.it.some(([invoiceCode]) => invoiceCode === code)) {
      rows.push({ c: code, e: 0, t: total, a: damaged.get(code) || 0, ok: false, x: 1 });
    }
  }
  return rows;
}

function onlyLabelChanges(before, after) {
  if (before.length !== after.length) return false;
  const afterById = new Map(after.map((entry) => [entry.id, entry]));
  if (afterById.size !== after.length) return false;
  return before.every((entry) => {
    const updated = afterById.get(entry.id);
    if (!updated) return false;
    const original = JSON.parse(JSON.stringify(entry));
    const changed = JSON.parse(JSON.stringify(updated));
    if (!Array.isArray(original.recs) || !Array.isArray(changed.recs) || original.recs.length !== changed.recs.length) return false;
    original.recs.forEach((record, index) => { delete record.ap; delete changed.recs[index].ap; });
    return JSON.stringify(original) === JSON.stringify(changed) &&
      updated.recs.every((record) => record.ap === 0 || record.ap === 1);
  });
}

function staffMaySave(next, session) {
  if (JSON.stringify(next.nfs) !== JSON.stringify(publicState(db.state, session.role).nfs) ||
      JSON.stringify(next.cat) !== JSON.stringify(db.state.cat)) return false;
  if (next.who !== session.displayName) return false;
  if (onlyLabelChanges(db.state.h, next.h)) return true;
  if (next.h.length !== db.state.h.length + 1 || !Array.isArray(next.h[0].recs)) return false;
  const added = next.h[0];
  const previous = next.h.slice(1);
  if (JSON.stringify(previous) !== JSON.stringify(db.state.h)) return false;
  const invoice = db.state.nfs.find((item) => item.id === added.nf && item.f === added.f);
  const result = invoice && calculateResult(invoice, added.recs);
  const validRecords = Array.isArray(added.recs) && added.recs.length > 0 &&
    added.recs.every((record) => record && db.state.cat.some((product) => product.c === record.c) &&
      Number.isInteger(record.q) && record.q > 0 && ["ok", "av"].includes(record.cond) &&
      /^\d{4}-\d{2}-\d{2}$/.test(record.v) && Number.isInteger(record.d) &&
      ["r", "a", "g"].includes(record.k) && record.ap === 0);
  if (!validRecords || !result || JSON.stringify(result) !== JSON.stringify(added.res) ||
      added.who !== session.displayName || !Number.isInteger(added.dur) || added.dur < 0 ||
      !Number.isFinite(Date.parse(added.at))) return false;
  const hasDivergence = result.some((row) => !row.ok);
  return hasDivergence ? Boolean(added.occ && typeof added.occ.who === "string" && added.occ.who.trim()) : !added.occ;
}

function staticResponse(response, request) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" });
    response.end("Método não permitido.");
    return;
  }
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(request.url, SERVER_URL).pathname);
  } catch {
    response.writeHead(400);
    response.end("Endereço inválido.");
    return;
  }
  if (pathname !== "/" && pathname !== `/${HTML_FILE}`) {
    response.writeHead(404);
    response.end("Página não encontrada.");
    return;
  }
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'self' https://fonts.googleapis.com https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
    ...(process.env.NODE_ENV === "production" ? { "Strict-Transport-Security": "max-age=31536000; includeSubDomains" } : {}),
  });
  if (request.method === "HEAD") return response.end();
  fs.createReadStream(HTML_PATH).on("error", (error) => {
    console.error(`Falha ao ler o HTML: ${error.message}`);
    response.destroy(error);
  }).pipe(response);
}

async function handleApi(request, response, pathname) {
  if (request.method === "POST" && pathname === "/api/login") {
    if (!sameOrigin(request)) return json(response, 403, { error: "Origem não autorizada." });
    const body = await readBody(request);
    const rawUsername = typeof body.username === "string" ? body.username.trim() : "";
    const username = rawUsername.length <= 40 ? rawUsername.toLowerCase() : "";
    const forwardedFor = process.env.TRUST_PROXY === "1" && request.headers["x-forwarded-for"];
    const ip = forwardedFor ? String(forwardedFor).split(",").pop().trim() : request.socket.remoteAddress || "unknown";
    const attemptKey = `${ip}:${username}`;
    if (loginAttempts.size >= 5000 && !loginAttempts.has(attemptKey)) {
      for (const [key, value] of loginAttempts) if (value.until <= Date.now()) loginAttempts.delete(key);
      if (loginAttempts.size >= 5000) return json(response, 429, { error: "Muitas tentativas de acesso. Aguarde e tente novamente." });
    }
    const attempt = loginAttempts.get(attemptKey) || { count: 0, until: Date.now() + 15 * 60 * 1000 };
    if (attempt.until <= Date.now()) { attempt.count = 0; attempt.until = Date.now() + 15 * 60 * 1000; }
    if (attempt.count >= 10) return json(response, 429, { error: "Muitas tentativas. Aguarde 15 minutos e tente novamente." });
    const user = db.users.find((item) => item.username.toLowerCase() === username && item.disabled !== true);
    if (!user || typeof body.password !== "string" || !verifyPassword(body.password, user)) {
      attempt.count += 1;
      loginAttempts.set(attemptKey, attempt);
      return json(response, 401, { error: "Usuário ou senha incorretos." });
    }
    loginAttempts.delete(attemptKey);
    const token = crypto.randomBytes(32).toString("hex");
    const session = { username: user.username, displayName: user.displayName, role: user.role, expiresAt: Date.now() + SESSION_TTL_MS };
    sessions.set(token, session);
    return json(response, 200, { user: { username: user.username, displayName: user.displayName, role: user.role } }, { "Set-Cookie": cookie(token, SESSION_TTL_MS / 1000) });
  }

  const session = getSession(request);
  if (request.method === "GET" && pathname === "/api/me") {
    return json(response, 200, { user: session ? { username: session.username, displayName: session.displayName, role: session.role } : null });
  }
  if (request.method === "POST" && pathname === "/api/logout") {
    if (!sameOrigin(request)) return json(response, 403, { error: "Origem não autorizada." });
    const token = cookies(request)[COOKIE_NAME];
    if (token) sessions.delete(token);
    return json(response, 200, { ok: true }, { "Set-Cookie": cookie("", 0) });
  }
  if (!session) return json(response, 401, { error: "Entre novamente." });

  if (request.method === "GET" && pathname === "/api/data") {
    return json(response, 200, { revision: db.revision, state: publicState(db.state, session.role), audit: session.role === "admin" ? db.audit : [] });
  }
  if (request.method === "POST" && pathname === "/api/compare") {
    if (!sameOrigin(request)) return json(response, 403, { error: "Origem não autorizada." });
    const body = await readBody(request);
    const invoice = db.state.nfs.find((item) => item.id === body.nf && item.f === body.f);
    if (!invoice) return json(response, 404, { error: "Nota não encontrada." });
    const rows = calculateResult(invoice, body.recs);
    if (!rows) return json(response, 400, { error: "A contagem enviada é inválida." });
    return json(response, 200, { rows });
  }
  if (request.method === "GET" && pathname === "/api/users") {
    if (session.role !== "admin") return json(response, 403, { error: "Somente o gerente pode acessar usuários." });
    return json(response, 200, { users: db.users.map(({ username, displayName, role, disabled }) => ({ username, displayName, role, disabled: disabled === true })) });
  }
  if (request.method === "POST" && pathname === "/api/users") {
    if (!sameOrigin(request)) return json(response, 403, { error: "Origem não autorizada." });
    if (session.role !== "admin") return json(response, 403, { error: "Somente o gerente pode criar usuários." });
    const body = await readBody(request);
    const username = typeof body.username === "string" ? body.username.trim() : "";
    const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
    if (!/^[\p{L}\p{N}._-]{3,40}$/u.test(username) || !displayName || displayName.length > 80 || !validPassword(body.password)) {
      return json(response, 400, { error: "Informe usuário válido, nome e senha com pelo menos 12 caracteres." });
    }
    if (db.users.some((user) => user.username.toLowerCase() === username.toLowerCase())) {
      return json(response, 409, { error: "Esse usuário já existe." });
    }
    const credentials = hashPassword(body.password);
    db.users.push({ username, displayName, role: "staff", ...credentials, createdAt: new Date().toISOString() });
    auditEntry(session, `Criou a conta de colaborador ${username}.`);
    db.revision += 1;
    writeDb();
    return json(response, 201, { ok: true, revision: db.revision, audit: db.audit });
  }
  if (request.method === "POST" && pathname === "/api/users/disable") {
    if (!sameOrigin(request)) return json(response, 403, { error: "Origem não autorizada." });
    if (session.role !== "admin") return json(response, 403, { error: "Somente o gerente pode alterar usuários." });
    const body = await readBody(request);
    const user = db.users.find((item) => item.username === body.username);
    if (!user || user.role === "admin") return json(response, 400, { error: "Conta não encontrada ou não pode ser desativada." });
    user.disabled = true;
    for (const [token, active] of sessions) if (active.username === user.username) sessions.delete(token);
    auditEntry(session, `Desativou a conta de colaborador ${user.username}.`);
    db.revision += 1;
    writeDb();
    return json(response, 200, { ok: true, revision: db.revision, audit: db.audit });
  }
  if (request.method === "GET" && pathname === "/api/backup") {
    if (session.role !== "admin") return json(response, 403, { error: "Somente o gerente pode fazer backup." });
    const backup = { format: "recebe-certo-backup-v1", exportedAt: new Date().toISOString(), state: db.state };
    return json(response, 200, backup, { "Content-Disposition": `attachment; filename="recebe-certo-backup-${new Date().toISOString().slice(0, 10)}.json"` });
  }
  if (request.method === "PUT" && pathname === "/api/backup") {
    if (!sameOrigin(request)) return json(response, 403, { error: "Origem não autorizada." });
    if (session.role !== "admin") return json(response, 403, { error: "Somente o gerente pode restaurar um backup." });
    const body = await readBody(request);
    if (body.format !== "recebe-certo-backup-v1" || !validState(body.state)) {
      return json(response, 400, { error: "Arquivo de backup inválido ou incompatível." });
    }
    db.state = normalizeState(body.state);
    auditEntry(session, "Restaurou um backup dos dados.");
    db.revision += 1;
    writeDb();
    return json(response, 200, { revision: db.revision, state: db.state, audit: db.audit });
  }
  if (request.method === "PUT" && pathname === "/api/data") {
    if (!sameOrigin(request)) return json(response, 403, { error: "Origem não autorizada." });
    const body = await readBody(request);
    if (!Number.isInteger(body.revision) || body.revision !== db.revision) {
      return json(response, 409, { error: "Os dados mudaram em outro aparelho. Atualize antes de salvar.", revision: db.revision });
    }
    if (!validState(body.state, session.role !== "admin")) return json(response, 400, { error: "Os dados enviados são inválidos." });
    const next = normalizeState(body.state);
    if (session.role !== "admin" && !staffMaySave(next, session)) {
      return json(response, 403, { error: "Essa alteração precisa ser feita pelo gerente." });
    }
    const action = describeStateChange(db.state, next);
    db.state = session.role === "admin" ? next : { ...db.state, h: next.h, who: next.who };
    auditEntry(session, action);
    db.revision += 1;
    writeDb();
    return json(response, 200, { revision: db.revision, audit: session.role === "admin" ? db.audit : [] });
  }
  return json(response, 404, { error: "Rota não encontrada." });
}

async function main() {
  if (!fs.existsSync(HTML_PATH)) throw new Error(`Arquivo HTML não encontrado: ${HTML_PATH}`);
  if (process.env.NODE_ENV === "production" && (process.env.COOKIE_SECURE !== "1" || process.env.TRUST_PROXY !== "1")) {
    throw new Error("Em produção, configure COOKIE_SECURE=1 e TRUST_PROXY=1 atrás de um proxy HTTPS confiável.");
  }
  if (process.argv.includes("--setup-admin")) {
    await setupAdmin();
    return;
  }
  db = readDb();
  if (!db.users.some((user) => user.role === "admin")) {
    await setupAdmin();
    db = readDb();
  }
  delete process.env.RECEBE_ADMIN_USERNAME;
  delete process.env.RECEBE_ADMIN_PASSWORD;
  const server = http.createServer((request, response) => {
    let pathname;
    try {
      pathname = new URL(request.url, SERVER_URL).pathname;
    } catch {
      response.writeHead(400);
      response.end();
      return;
    }
    if (pathname.startsWith("/api/")) {
      handleApi(request, response, pathname).catch((error) => {
        console.error(`Erro na API: ${error.message}`);
        if (!response.headersSent) json(response, error.status || 500, { error: error.status ? error.message : "Erro interno do servidor." });
        else response.destroy(error);
      });
      return;
    }
    staticResponse(response, request);
  });
  server.on("error", (error) => {
    console.error(`Não foi possível iniciar o servidor: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(PORT, HOST, () => {
    console.log(`Recebe Certo disponível em ${SERVER_URL}`);
    console.log(`Dados persistidos em ${DB_PATH}`);
    if (process.env.NODE_ENV === "production" && !cookieSecure) {
      console.error("Atenção: configure COOKIE_SECURE=1 ao usar HTTPS.");
    }
  });
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
