require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const https = require('https');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const rateLimit = require('express-rate-limit');
const { open } = require('sqlite');
const sqlite3Internal = require('sqlite3');
const { Resend } = require('resend');
const { ethers } = require('ethers');
// Configuración de Resend limpia
const resend = new Resend(process.env.RESEND_API_KEY);

// Función para generar la cartera de Polygon al vuelo
function generarWalletIndividual() {
    const wallet = ethers.Wallet.createRandom();
    return {
        address: wallet.address,
        privatekey: wallet.privateKey
    };
}

const app = express();
app.disable('etag');
// MAPA EN MEMORIA PARA RECUPERACIÓN DE PIN CON CÓDIGOS OTP (EXPIRAN EN 5 MINUTOS)
const codigosRecuperacion = new Map();

// Requerido por Railway/Render para lectura de IPs tras proxy
app.set('trust proxy', 1);

// Middleware
app.use(express.json());

app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
    return res.status(400).json({ success: false, message: "JSON inválido o cuerpo vacío en la petición." });
  }
  return next(err);
});
app.use(express.urlencoded({ extended: true }));

let db;

// ==========================================
// FUNCIÓN AUXILIAR DE ENVÍO DE CORREOS CON RESEND
// ==========================================
async function enviarCorreoResend(destino, asunto, mensajeHtml) {
  try {
    const respuesta = await resend.emails.send({
      from: 'PagoMovil USDT <no-reply@pagomovilusdt.com>',
      to: [destino],
      subject: asunto,
      html: mensajeHtml,
    });
    if (respuesta.error) {
      console.error('❌ Error Resend API:', JSON.stringify(respuesta.error));
      return false;
    }
    console.log('✅ Correo de Resend enviado con éxito. ID:', respuesta.data?.id || respuesta.id);
    return true;
  } catch (err) {
    console.error('⚠️ Error al enviar correo vía Resend:', err.message);
    return false;
  }
}


// ==========================================
// CONFIGURACIÓN DE BASE DE DATOS (SQLITE ASÍNCRONO OPTIMIZADO)
// ==========================================
async function inicializarBaseDatos() {
    try {
        const dbPath = path.resolve(__dirname, 'monedero.db');
        db = await open({
            filename: dbPath,
            driver: sqlite3Internal.Database
        });

        console.log('Conectado a la base de datos SQLite exitosamente.');

        // Inicializar tablas completas y comercio por defecto
        await db.exec(`
            CREATE TABLE IF NOT EXISTS usuarios (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                telefono TEXT UNIQUE,
                pinSeguridad TEXT,
                accountType TEXT DEFAULT 'natural',
                dailyLimit REAL DEFAULT 1000.00,
                upgradedAt TEXT
            );

            CREATE TABLE IF NOT EXISTS wallets (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER,
                usdt_balance REAL DEFAULT 0.00,
                FOREIGN KEY(user_id) REFERENCES usuarios(id)
            );

            CREATE TABLE IF NOT EXISTS transacciones (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                referencia TEXT,
                monto REAL,
                telefonoEmisor TEXT,
                telefonoDestino TEXT,
                reference_hash TEXT UNIQUE,
                fechaHora TEXT
            );

            CREATE TABLE IF NOT EXISTS metodos_pago (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                cedulaTitular TEXT,
                metodo TEXT,
                cuentaDestino TEXT,
                fechaRegistro TEXT
            );

            CREATE TABLE IF NOT EXISTS comisiones (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                tipo TEXT,
                monto REAL,
                referencia TEXT,
                fechaHora TEXT
            );
        `);

        // Asegurar columnas opcionales si no existen
        try { await db.exec("ALTER TABLE usuarios ADD COLUMN merchant_id TEXT;"); } catch (e) {}
        try { await db.exec("ALTER TABLE usuarios ADD COLUMN metodoVinculado INTEGER DEFAULT 0;"); } catch (e) {}
try { await db.exec("ALTER TABLE usuarios ADD COLUMN compromiso_frases_aceptado INTEGER DEFAULT 0;"); } catch (e) {}
try { await db.exec("ALTER TABLE usuarios ADD COLUMN compromiso_frases_fecha TEXT;"); } catch (e) {}
try { await db.exec("ALTER TABLE usuarios ADD COLUMN usuario_reconocido_verificado INTEGER DEFAULT 0;"); } catch (e) {}
try { await db.exec("ALTER TABLE usuarios ADD COLUMN usuario_reconocido_fecha TEXT;"); } catch (e) {}
        
        // Columnas para la billetera criptográfica única y permanente del usuario
        try { await db.exec("ALTER TABLE usuarios ADD COLUMN assigned_wallet TEXT;"); } catch (e) {}
        try { await db.exec("ALTER TABLE usuarios ADD COLUMN private_key TEXT;"); } catch (e) {}

        // REGLA DE ORO: Índice único para que SQLite prohíba 100% que dos usuarios tengan la misma wallet
        try {  
            await db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_usuarios_wallet ON usuarios(assigned_wallet);");  
        } catch (e) {}

    } catch (err) {
        console.error('❌ Error al inicializar SQLite:', err.message);
    }
}

inicializarBaseDatos();

// ==========================================
// CONFIGURACIÓN DE RATE LIMITING (SEGURIDAD DIFERENCIADA)
// ==========================================
const obtenerIpSegura = (req) => {
    const rawIp = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.ip || '0.0.0.0';
    return String(rawIp).split(',')[0].trim();
};

const limiterPagos = rateLimit({
    windowMs: 120 * 60 * 1000, 
    max: 30,
    keyGenerator: obtenerIpSegura,
    validate: false,
    message: { 
        success: false, 
        message: 'Demasiadas solicitudes procesadas. Por seguridad intente de nuevo más tarde.' 
    },
    standardHeaders: true,
    legacyHeaders: false,
});

const limiterRegistroBot = rateLimit({
    windowMs: 120 * 60 * 1000,
    max: 3,
    keyGenerator: obtenerIpSegura,
    validate: false,
    message: {
        success: false,
        message: 'Demasiados intentos de registro desde esta conexión. Intente más tarde.'
    },
    standardHeaders: true,
    legacyHeaders: false,
});

const limiterConsultasComercio = rateLimit({
    windowMs: 1 * 60 * 1000,
    max: 120,
    keyGenerator: obtenerIpSegura,
    validate: false,
    standardHeaders: true,
    legacyHeaders: false,
});

const limiterGeneral = rateLimit({
    windowMs: 120 * 60 * 1000,
    max: 1000,
    keyGenerator: obtenerIpSegura,
    validate: false
});

app.use(limiterGeneral);

const publicPath = path.resolve(__dirname, 'frontend', 'public');
app.use(express.static(publicPath));
app.use('/public', express.static(publicPath));
app.get('/', (req, res) => {
  res.sendFile('/root/pagomovil-usdt/frontend/public/authMovilUI.html');
});
app.get('/auth', (req, res) => {
  res.sendFile('/root/pagomovil-usdt/frontend/public/authMovilUI.html');
});

app.get('/panel', (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  res.sendFile('/root/pagomovil-usdt/frontend/public/pagoMovilUI.html');
});
app.get('/recarga', (req, res) => {
  res.sendFile('/root/pagomovil-usdt/frontend/public/recargaMovilUI.html');
});
app.get('/historial', (req, res) => {
  res.sendFile('/root/pagomovil-usdt/frontend/public/historialMovilUI.html');
});
app.get('/admin', (req, res) => {
  res.sendFile('/root/pagomovil-usdt/frontend/public/admin.html');
});




// ==========================================
// PARÁMETROS Y TARIFAS DE PLATAFORMA (POLYGON RED ÚNICA)
// ==========================================
const BINANCE_COMMISSION_WALLET = process.env.BINANCE_COMMISSION_WALLET || 'Binance Pay / Wallet ID';
const POLYGON_USDT_CONTRACT = '0xc2132d05d31c914a87c6611c10748aeb04b58e2f'; // USDT oficial en Polygon
const PLATFORM_POLYGON_WALLET = (process.env.PLATFORM_POLYGON_WALLET || '').toLowerCase(); // Tu wallet receptor oficial en Polygon

const COMISION_FIJA_USUARIO = 1.00;         
const COMISION_PORCENTAJE_COMERCIO = 0.015;  // 3%
const COMISION_MINIMA_COMERCIO = 2.00;      // Mínimo $2.00 USDT
const COSTO_CAMBIO_PLAN_COMERCIAL = 5.00;

const MONTO_MINIMO_RECARGA = 5.00;
const PORCENTAJE_RECARGA = 0.015; 
const MINIMO_COMISION_RECARGA = 1.00;

const PORCENTAJE_RETIRO = 0.015;  
const MINIMO_COMISION_RETIRO = 1.00;

function calcularComisionComercio(montoVenta) {
    let comisionCalculada = parseFloat(montoVenta) * COMISION_PORCENTAJE_COMERCIO;
    return comisionCalculada < COMISION_MINIMA_COMERCIO ? COMISION_MINIMA_COMERCIO : Number(comisionCalculada.toFixed(2));
}

function calcularComisionRecarga(monto) {
    let comisionCalculada = parseFloat(monto) * PORCENTAJE_RECARGA;
    return comisionCalculada < MINIMO_COMISION_RECARGA ? MINIMO_COMISION_RECARGA : Number(comisionCalculada.toFixed(2));
}

function calcularComisionRetiro(monto) {
    let comisionCalculada = parseFloat(monto) * PORCENTAJE_RETIRO;
    return comisionCalculada < MINIMO_COMISION_RETIRO ? MINIMO_COMISION_RETIRO : Number(comisionCalculada.toFixed(2));
} 

// ==========================================
// VALIDADOR AUTOMÁTICO BLOCKCHAIN (HTTP DIRECTO)
// ==========================================
async function consultarSaldoUsdtPolygon(walletAddress) {
  return new Promise((resolve) => {
    if (!walletAddress || !/^0x[a-fA-F0-9]{40}$/.test(walletAddress.trim())) {
      return resolve({ ok: false, saldo: 0, mensaje: "Cartera Polygon asignada no válida." });
    }
    const cleanAddr = walletAddress.trim().toLowerCase().replace(/^0x/, "").padStart(64, "0");
    const callData = "0x70a08231" + cleanAddr;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method: "eth_call",
      params: [{ to: "0xc2132D05D31c914a87C6611C10748AECB3329081", data: callData }, "latest"],
      id: 1
    });
    const req = https.request({
      hostname: "polygon-mainnet.g.alchemy.com",
      path: "/v2/alh_QXifklhC8Iqox8-9wTbcR",
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
    }, (res) => {
      let body = "";
      res.on("data", (ch) => (body += ch));
      res.on("end", () => {
        try {
          const json = JSON.parse(body);
          if (!json.result || json.result === "0x") {
            return resolve({ ok: true, saldo: 0, mensaje: "Saldo 0 en Polygon." });
          }
          const rawUnits = BigInt(json.result);
          const saldoUsdt = Number(rawUnits) / 1e6;
          return resolve({ ok: true, saldo: saldoUsdt, mensaje: "Saldo consultado en Polygon." });
        } catch (e) {
          return resolve({ ok: false, saldo: 0, mensaje: "Error leyendo respuesta de Polygon." });
        }
      });
    });
    req.on("error", () => resolve({ ok: false, saldo: 0, mensaje: "Error de red consultando Polygon." }));
    req.write(payload);
    req.end();
  });
}

async function verificarHashPolygonEnBlockchain(txHash, montoEsperadoMinimo) {
  return new Promise((resolve) => {
    if (!txHash || !/^0x[a-fA-F0-9]{64}$/.test(txHash.trim())) {
      return resolve({ valido: false, mensaje: 'Hash de transacción de Polygon inválido (debe ser 0x + 64 hex).' });
    }
    const cleanHash = txHash.trim().toLowerCase();
    const rpcUrl = (process.env.POLYGON_RPC_URL || 'https://polygon-mainnet.g.alchemy.com/v2/aih_QXifklhC8Iqox8-9wTbcR').trim();
    let parsedUrl;
    try {
      parsedUrl = new URL(rpcUrl);
    } catch (_) {
      return resolve({ valido: false, mensaje: 'POLYGON_RPC_URL inválido en .env.' });
    }

    const data = JSON.stringify({
      jsonrpc: '2.0',
      method: 'eth_getTransactionReceipt',
      params: [cleanHash],
      id: 1
    });

    const client = parsedUrl.protocol === 'http:' ? require('http') : require('https');
    const req = client.request({
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (parsedUrl.protocol === 'http:' ? 80 : 443),
      path: parsedUrl.pathname + parsedUrl.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data)
      }
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const responseJson = JSON.parse(body);
          const receipt = responseJson && responseJson.result;
          if (!receipt || receipt.status !== '0x1') {
            return resolve({ valido: false, mensaje: 'La transacción falló o aún no está confirmada.' });
          }

          const USDT_POLYGON = '0xc2132d05d31c914a87c6611c10748aeb0487e8d5';
          const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
          const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
          const usdtTransfers = logs.filter((log) =>
            log &&
            String(log.address || '').toLowerCase() === USDT_POLYGON &&
            Array.isArray(log.topics) &&
            String(log.topics[0] || '').toLowerCase() === TRANSFER_TOPIC
          );

          if (!usdtTransfers.length) {
            return resolve({ valido: false, mensaje: 'El hash no contiene una transferencia ERC-20 USDT válida en Polygon.' });
          }

          const minimoNum = Number(montoEsperadoMinimo);
          if (Number.isFinite(minimoNum) && minimoNum > 0) {
            const minUnits = BigInt(Math.round(minimoNum * 1e6));
            const cumpleMonto = usdtTransfers.some((log) => {
              try {
                const rawVal = log.data && log.data !== '0x' ? BigInt(log.data) : 0n;
                return rawVal >= minUnits;
              } catch (_) {
                return false;
              }
            });
            if (!cumpleMonto) {
              return resolve({ valido: false, mensaje: 'La transferencia USDT en Polygon es menor al monto esperado.' });
            }
          }

          return resolve({ valido: true, mensaje: 'Transferencia USDT verificada en Polygon.' });
        } catch (err) {
          return resolve({ valido: false, mensaje: 'Error procesando respuesta de la blockchain.' });
        }
      });
    });

    req.on('error', (e) => {
      console.error('Error de conexión RPC Polygon:', e.message);
      return resolve({ valido: false, mensaje: 'Error de red consultando la blockchain.' });
    });

    req.write(data);
    req.end();
  });
}
// ==========================================
// FUNCIÓN ÚNICA Y SEGURA DE ENVÍO POR GREEN-API
// ==========================================
function formatearNumeroWhatsapp(numero) {
    if (!numero) return null;
    let numLimpio = numero.toString().trim().replace(/\D/g, '');
    if (numLimpio.startsWith('0')) {
        numLimpio = numLimpio.substring(1);
    }
    return numLimpio;
}

async function enviarMensajeWhatsappSeguro(numero, mensaje) {
  const idInstance = process.env.GREEN_API_ID_INSTANCE;
  const apiTokenInstance = process.env.GREEN_API_TOKEN_INSTANCE;

  if (!idInstance || !apiTokenInstance) {
    console.error("⚠️ Credenciales de Green-API no configuradas en el archivo .env");
    return false;
  }

  try {
    let numLimpio = formatearNumeroWhatsapp(numero);
    if (!numLimpio) {
      console.warn("⚠️ Número inválido o vacío para WhatsApp:", numero);
      return false;
    }

    let chatId = numLimpio.startsWith("58") ? `${numLimpio}@c.us` : `58${numLimpio}@c.us`;

    const data = JSON.stringify({
      chatId: chatId,
      message: mensaje
    });

    const serverPrefix = idInstance.toString().substring(0, 4);

    const options = {
      hostname: `${serverPrefix}.api.green-api.com`,
      port: 443,
      path: `/waInstance${idInstance}/sendMessage/${apiTokenInstance}`,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(data)
      },
      timeout: 25000
    };

    return await new Promise((resolve) => {
      const req = https.request(options, (res) => {
        let responseBody = "";
        res.on("data", (chunk) => { responseBody += chunk; });
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            console.log(`✅ Mensaje de Green-API enviado con éxito a ${chatId} | Respuesta:`, responseBody);
            resolve(true);
          } else {
            console.error(`⚠️ Error al enviar Whatsapp vía Green-API (${res.statusCode}) a ${chatId}:`, responseBody);
            resolve(false);
          }
        });
      });

      req.on("timeout", () => {
        console.error(`⚠️ Timeout al enviar Whatsapp vía Green-API a ${chatId}`);
        req.destroy();
        resolve(false);
      });

      req.on("error", (e) => {
        console.error(`⚠️ Excepción de red al enviar mensaje WhatsApp a ${chatId}:`, e.message);
        resolve(false);
      });

      req.write(data);
      req.end();
    });
  } catch (e) {
    console.error("⚠️ Excepción al enviar mensaje WhatsApp:", e.message);
    return false;
  }
}

function obtenerAdminPass() {
  if (process.env.ADMIN_PANEL_PASS && process.env.ADMIN_PANEL_PASS.trim()) {
    return process.env.ADMIN_PANEL_PASS.trim();
  }
  try {
    const envRaw = fsAdmin.readFileSync(envFilePath, 'utf8');
    const m = envRaw.match(/^ADMIN_PANEL_PASS=(.*)$/m);
    if (m && m[1].trim()) {
      process.env.ADMIN_PANEL_PASS = m[1].trim();
      return process.env.ADMIN_PANEL_PASS;
    }
  } catch (_) {}
  return '';
}

function guardarAdminPass(nuevaClave) {
  const limpia = String(nuevaClave || '').trim();
  if (!limpia) return false;
  process.env.ADMIN_PANEL_PASS = limpia;
  try {
    let envRaw = fsAdmin.existsSync(envFilePath) ? fsAdmin.readFileSync(envFilePath, 'utf8') : '';
    if (/^ADMIN_PANEL_PASS=/m.test(envRaw)) {
      envRaw = envRaw.replace(/^ADMIN_PANEL_PASS=.*$/m, `ADMIN_PANEL_PASS=${limpia}`);
    } else {
      envRaw = envRaw.trimEnd() + `
ADMIN_PANEL_PASS=${limpia}
`;
    }
    fsAdmin.writeFileSync(envFilePath, envRaw, 'utf8');
  } catch (_) {}
  return true;
}

function verificarClaveAdmin(req, res, next) {
  const claveConfigurada = obtenerAdminPass();
  const claveEnviada = String(req.headers['x-admin-pass'] || req.query.adminPass || '').trim();
  if (!claveConfigurada) {
    return res.status(401).json({ success: false, needsSetup: true, message: 'Configura tu clave de administrador para acceder.' });
  }
  if (!claveEnviada || claveEnviada !== claveConfigurada) {
    return res.status(401).json({ success: false, message: 'Clave de administrador incorrecta.' });
  }
  return next();
}

app.post('/api/admin/auth/setup', (req, res) => {
  const actual = obtenerAdminPass();
  const { nuevaClave, claveActual } = req.body || {};
  if (!nuevaClave || String(nuevaClave).trim().length < 4) {
    return res.status(400).json({ success: false, message: 'La clave debe tener al menos 4 caracteres.' });
  }
  if (actual && String(claveActual || '').trim() !== actual) {
    return res.status(401).json({ success: false, message: 'Clave actual incorrecta.' });
  }
  guardarAdminPass(nuevaClave);
  return res.json({ success: true, message: 'Clave de administrador guardada.' });
});

app.post('/api/admin/auth/verificar', verificarClaveAdmin, (req, res) => {
  return res.json({ success: true });
});

app.get('/api/admin/balance', verificarClaveAdmin, async (req, res) => {
  try {
    const rowWallets = await db.get('SELECT SUM(CASE WHEN typeof(usdt_balance) IN ("integer","real") AND isfinite(usdt_balance) THEN usdt_balance ELSE 0 END) AS totalUsuarios FROM wallets');
    const rowBinance = await db.get("SELECT SUM(CASE WHEN typeof(monto) IN ('integer','real') AND isfinite(monto) THEN monto ELSE 0 END) AS totalBinance FROM comisiones WHERE tipo = 'binance'");

    const rawSaldo = Number(rowWallets && rowWallets.totalUsuarios);
    const rawGanancia = Number(rowBinance && rowBinance.totalBinance);
    const saldoUsuarios = Number.isFinite(rawSaldo) ? rawSaldo : 0;
    const gananciaBinance = Number.isFinite(rawGanancia) ? rawGanancia : 0;

    res.json({
      success: true,
      saldoUsuarios: saldoUsuarios.toFixed(2),
      gananciaBinance: gananciaBinance.toFixed(2),
      totalGanancias: gananciaBinance.toFixed(2)
    });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// NUEVO: RUTA DE LISTADO Y CONTEO DE USUARIOS PARA EL PANEL ADMIN
app.post('/api/wallet-backup/aceptar-compromiso', async (req, res) => {
  try {
    const telefono = String((req.body && req.body.telefono) || "").trim();
    const cedula = String((req.body && req.body.cedula) || "").trim();
    const fecha = String((req.body && req.body.fecha) || new Date().toISOString()).trim();
    if (telefono || cedula) {
      await db.run(
        `UPDATE usuarios
         SET compromiso_frases_aceptado = 1,
             compromiso_frases_fecha = COALESCE(?, datetime('now')),
             usuario_reconocido_verificado = CASE WHEN COALESCE(respaldo_completado, 0) = 1 THEN 1 ELSE COALESCE(usuario_reconocido_verificado, 0) END,
             usuario_reconocido_fecha = CASE WHEN COALESCE(respaldo_completado, 0) = 1 THEN COALESCE(usuario_reconocido_fecha, ?, datetime('now')) ELSE usuario_reconocido_fecha END
         WHERE (? != '' AND telefono = ?) OR (? != '' AND cedula = ?)`,
        [fecha, fecha, telefono, telefono, cedula, cedula]
      );
    }
    res.json({ success: true, aceptado: true, fecha });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/wallet-backup/estado-verificacion', async (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  try {
    const telefono = String(req.query.telefono || '').trim();
    const cedula = String(req.query.cedula || '').trim();
    if (!telefono && !cedula) {
      return res.json({
        ok: true,
        respaldado: false,
        compromiso_aceptado: false,
        usuario_reconocido_verificado: false
      });
    }
    const row = await db.get(
      `SELECT respaldo_completado, compromiso_frases_aceptado, usuario_reconocido_verificado
       FROM usuarios
       WHERE (? != '' AND telefono = ?) OR (? != '' AND cedula = ?)
       LIMIT 1`,
      [telefono, telefono, cedula, cedula]
    );
    if (!row) {
      return res.json({
        ok: true,
        respaldado: false,
        compromiso_aceptado: false,
        usuario_reconocido_verificado: false
      });
    }
    return res.json({
      ok: true,
      respaldado: Number(row.respaldo_completado || 0) === 1,
      compromiso_aceptado: Number(row.compromiso_frases_aceptado || 0) === 1,
      usuario_reconocido_verificado: Number(row.usuario_reconocido_verificado || 0) === 1
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/wallet-backup/marcar-reconocido', async (req, res) => {
  try {
    const telefono = String((req.body && req.body.telefono) || "").trim();
    const cedula = String((req.body && req.body.cedula) || "").trim();
    const fecha = new Date().toISOString();
    if (telefono || cedula) {
      await db.run(
        `UPDATE usuarios
         SET usuario_reconocido_verificado = CASE WHEN COALESCE(respaldo_completado, 0) = 1 AND COALESCE(compromiso_frases_aceptado, 0) = 1 THEN 1 ELSE COALESCE(usuario_reconocido_verificado, 0) END,
            usuario_reconocido_fecha = CASE WHEN COALESCE(respaldo_completado, 0) = 1 AND COALESCE(compromiso_frases_aceptado, 0) = 1 THEN COALESCE(usuario_reconocido_fecha, ?) ELSE usuario_reconocido_fecha END
         WHERE (? != '' AND telefono = ?) OR (? != '' AND cedula = ?)`,
        [fecha, telefono, telefono, cedula, cedula]
      );
    }
    res.json({ success: true, reconocido: true, fecha });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/admin/usuarios', verificarClaveAdmin, async (req, res) => {
    try {
        const rows = await db.all(`
            SELECT usuarios.id, usuarios.telefono, usuarios.cedula, usuarios.accountType, usuarios.merchant_id, usuarios.respaldo_completado, usuarios.respaldo_fecha, usuarios.compromiso_frases_aceptado, usuarios.compromiso_frases_fecha, wallets.usdt_balance 
            FROM usuarios 
            LEFT JOIN wallets ON usuarios.id = wallets.user_id 
            WHERE COALESCE(usuarios.telefono, '') NOT LIKE 'BOT_%' AND COALESCE(usuarios.telefono, '') NOT LIKE 'INACTIVO_%' 
            ORDER BY usuarios.id DESC
        `);
        res.json({ success: true, usuarios: rows });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/saldo/:telefono', limiterConsultasComercio, async (req, res) => {
    const busqueda = (req.params.telefono || '').trim();

    try {
        const row = await db.get(`
            SELECT usuarios.telefono, usuarios.merchant_id, usuarios.accountType, usuarios.dailyLimit, usuarios.metodoVinculado, usuarios.respaldo_completado, wallets.usdt_balance
            FROM usuarios
            LEFT JOIN wallets ON usuarios.id = wallets.user_id
            WHERE usuarios.telefono = ? OR usuarios.merchant_id = ?
        `, [busqueda, busqueda]);

        if (!row) {
            return res.status(404).json({ success: false, message: 'Usuario no encontrado.' });
        }

        res.json({
            success: true,
            telefono: row.telefono,
            merchantId: row.merchant_id,
            accountType: row.accountType,
            dailyLimit: row.dailyLimit || 1000.00,
            saldoUSDT: row.usdt_balance || 0.00,
            metodoVinculado: row.metodoVinculado === 1,
      respaldoCompletado: Number(row.respaldo_completado || 0) === 1
        });
    } catch (err) {
        console.error("Error consultando saldo:", err.message);
        return res.status(500).json({ success: false, message: 'Error interno al consultar saldo.' });
    }
});

// ==========================================
// RUTA OFICIAL DE INICIO DE SESIÓN POR PIN (CON SOPORTE DE PIN TEMPORAL DE 6 DÍGITOS Y BLOQUEO CERO TERCEROS)
// ==========================================
app.post('/api/login', limiterPagos, async (req, res) => {
    const telefono = (req.body.telefono || req.body.telefonoUsuario || '').trim();
    const pinSeguridad = (req.body.pinSeguridad || '').trim();

    if (!telefono || !pinSeguridad) {
        return res.status(400).json({ success: false, message: '⚠️ El teléfono y el PIN son obligatorios.' });
    }

    try {
        const usuario = await db.get('SELECT id, telefono, pinSeguridad, assigned_wallet FROM usuarios WHERE telefono = ? OR merchant_id = ?', [telefono, telefono]);
        if (!usuario) {
            return res.status(404).json({ success: false, message: '❌ El número no está registrado. Complete primero su registro y vinculación abajo (Cédula, Método y Correo/Cuenta) para crear su cuenta.' });
        }

        // VALIDACIÓN DE PIN: Soporta PIN fijo de 4 dígitos O PIN temporal de 6 dígitos activo en memoria
        let pinValido = false;
        if (pinSeguridad.length === 6) {
            const registroOTP = codigosRecuperacion.get(usuario.telefono);
            if (registroOTP && registroOTP.otp === pinSeguridad && (Date.now() - registroOTP.timestamp <= 20 * 60 * 1000)) {
                pinValido = true;
                codigosRecuperacion.delete(usuario.telefono); // Limpiar OTP usado
            }
        }
        
        if (!pinValido && usuario.pinSeguridad && usuario.pinSeguridad === pinSeguridad) {
            pinValido = true;
        }

        if (!pinValido) {
            return res.status(401).json({ success: false, message: '❌ PIN de seguridad incorrecto o código temporal expirado.' });
        }

        // VALIDACIÓN CERO TERCEROS: Verificar que posea método o monedero de recepción vinculado
        const esComercio = usuario.accountType === 'comercial' || usuario.accountType === 'emprendedor';
        if (usuario.metodoVinculado !== 1 && !esComercio) {
            return res.status(403).json({
                success: false,
                bloqueoRegistro: true,
                message: '❌ Acceso restringido. Para continuar, complete abajo su Cédula, Método/Exchange y Correo/Cuenta de recepción.',
                telefono: usuario.telefono
            });
        }

        res.json({ 
            success: true, 
            message: '¡Acceso autorizado!',
            telefono: usuario.telefono,
            accountType: usuario.accountType,
            merchantId: usuario.merchant_id,
            metodoVinculado: true
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: '❌ Error interno al procesar el inicio de sesión.' });
    }
});

// ==========================================
// RUTA OFICIAL PARA CAMBIO DE PIN DE SEGURIDAD
// ==========================================
app.post('/api/cambiar-pin', limiterPagos, async (req, res) => {
  const telefono = String(req.body.telefono || req.body.telefonoUsuario || '').trim();
  const pinActual = String(req.body.pinActual || '').trim();
  const pinNuevo = String(req.body.pinNuevo || '').trim();
  const ultimos4Cedula = String(req.body.ultimos4Cedula || req.body.cedula4 || req.body.ultimos4 || '').replace(/\D/g, '').trim();
  const correoInput = String(req.body.correo || req.body.email || '').trim().toLowerCase();

  if (!telefono || !pinNuevo) {
    return res.status(400).json({ success: false, message: 'El teléfono y el nuevo PIN son obligatorios.' });
  }

  if (!/^\d{4}$/.test(pinNuevo)) {
    return res.status(400).json({ success: false, message: 'El nuevo PIN debe ser estrictamente de 4 dígitos.' });
  }

  const esRecuperacionIdentidad = Boolean(ultimos4Cedula || correoInput);
  if (!esRecuperacionIdentidad && !pinActual) {
    return res.status(400).json({ success: false, message: 'Ingresa tu PIN actual o los últimos 4 dígitos de tu cédula y tu correo registrado.' });
  }

  if (esRecuperacionIdentidad && (!/^\d{4}$/.test(ultimos4Cedula) || !correoInput)) {
    return res.status(400).json({ success: false, message: 'Para recuperar tu PIN debes ingresar los últimos 4 dígitos de tu cédula y tu correo registrado.' });
  }

  try {
    const telLimpio = telefono.replace(/\D/g, '');
    const usuario = await db.get(
      'SELECT * FROM usuarios WHERE telefono = ? OR telefono = ? OR merchant_id = ?',
      [telefono, telLimpio, telefono]
    );

    if (!usuario) {
      return res.status(404).json({ success: false, message: 'Usuario no encontrado en el sistema.' });
    }

    if (esRecuperacionIdentidad) {
      const cedulaLimpia = String(usuario.cedula || '').replace(/\D/g, '');
      const correoRegistrado = String(usuario.correo || '').trim().toLowerCase();
      const ult4Registrados = cedulaLimpia.slice(-4);

      if (!ult4Registrados || ult4Registrados.length < 4 || ult4Registrados !== ultimos4Cedula || !correoRegistrado || correoRegistrado !== correoInput) {
        return res.status(403).json({ success: false, message: 'Los últimos 4 dígitos de la cédula o el correo no coinciden con la cuenta.' });
      }
    } else {
      let pinActualValido = false;
      if (pinActual.length === 6) {
        const registroOTP = codigosRecuperacion.get(usuario.telefono);
        if (registroOTP && registroOTP.otp === pinActual && (Date.now() - registroOTP.timestamp <= 20 * 60 * 1000)) {
          pinActualValido = true;
          codigosRecuperacion.delete(usuario.telefono);
        }
      }
      if (!pinActualValido && usuario.pinSeguridad && usuario.pinSeguridad === pinActual) {
        pinActualValido = true;
      }
      if (!pinActualValido) {
        return res.status(401).json({ success: false, message: 'El PIN actual ingresado es incorrecto.' });
      }
    }

    await db.run('UPDATE usuarios SET pinSeguridad = ? WHERE id = ?', [pinNuevo, usuario.id]);

const avisoSeguridad = '*SEGURIDAD ACTUALIZADA*\n\nTu PIN de seguridad de 4 digitos ha sido modificado con éxito.\nSi no fuiste tú, dirígete a nuestro bot o canales de soporte.';
    if (typeof enviarMensajeWhatsappSeguro === 'function' && usuario.telefono) {
      await Promise.resolve(enviarMensajeWhatsappSeguro(usuario.telefono, avisoSeguridad)).catch(() => {});
    }

    return res.json({
      success: true,
      message: '¡PIN actualizado con éxito! Si no fuiste tú, dirígete a nuestro bot o soporte.',
      notificacion: 'PIN actualizado. Si no reconoces este cambio, dirígete al bot de soporte.'
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Error interno al actualizar el PIN.' });
  }
});

// ==========================================
// RUTA DE REGISTRO DE MÉTODOS / MONEDEROS DE RECEPCIÓN (VERIFICACIÓN ÚNICA CERO TERCEROS)
// ==========================================
app.post('/api/registrar-metodos', limiterRegistroBot, async (req, res) => {
    const { cedulaTitular: cedRaw, metodo: metRaw, cuentaDestino: destRaw } = req.body || {};
    const cedCheck = String(cedRaw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    const destCheck = String(destRaw || '').trim().toLowerCase();
    const cedulasBloqueadas = new Set(['V12345678', '12345678', 'V99999999', '99999999', 'V11111111', '11111111', 'V99000001', 'V99000002', 'V99000003']);
    if (cedulasBloqueadas.has(cedCheck) || /^0x0{20,}/.test(destCheck)) {
        return res.status(400).json({ success: false, message: 'Registro bloqueado por datos inválidos o de prueba.' });
    }
    const { cedulaTitular, metodo, cuentaDestino, telefono, frase12Vinculo, palabraVinculo, fraseVinculacion } = req.body;
  const fraseVinculoLimpia = String(frase12Vinculo || palabraVinculo || fraseVinculacion || '').trim();
  let telLimpio = null;
  if (telefono !== undefined && telefono !== null && String(telefono).trim() !== "") {
    const telRawStr = String(telefono).trim();
    if (/\b(bot|test|prueba|fake|admin)\b/i.test(telRawStr) || /[a-zA-Z]/.test(telRawStr)) {
      return res.status(400).json({ success: false, message: "Registro bloqueado por teléfono inválido o de prueba." });
    }
    telLimpio = telRawStr.replace(/\D/g, "");
    if (!/^(0412|0414|0416|0424|0426)\d{7}$/.test(telLimpio)) {
      return res.status(400).json({ success: false, message: "Ingrese un número móvil válido de 11 dígitos (Ej: 04121234567)." });
    }
  }

    if (!cedulaTitular || !metodo || !cuentaDestino) {
    return res.status(400).json({ success: false, message: 'Faltan datos obligatorios para vincular tu método o cuenta.' });
  }
  if (false) {
        return res.status(400).json({ success: false, message: 'Faltan datos obligatorios para vincular tu monedero o cuenta de recepción.' });
    }

    const cedulaLimpia = cedulaTitular.trim();
    const regexCedula = /^[VEJGvejg]?[-]?\d{6,10}$/;
    if (!regexCedula.test(cedulaLimpia)) {
        return res.status(400).json({ 
            success: false, 
            message: '❌ Cédula inválida. Ingrese un documento de identidad real (Ej: V12345678 o 12345678).' 
        });
    }

    const destinoLimpio = cuentaDestino.trim().toLowerCase();
    const metodoElegido = metodo.trim().toLowerCase();
    let esValido = false;
    let mensajeErrorFormato = '';
    let correoExtraido = null;
    const metodosSoportados = ['binance', 'airtm', 'bybit', 'okx', 'trc20', 'bep20', 'polygon'];
   
    if (!metodosSoportados.includes(metodoElegido)) {
        return res.status(400).json({ success: false, message: '❌ El método de pago, exchange o monedero seleccionado no es válido.' });
    }

    if (metodoElegido === 'binance') {
        const regexBinanceEmail = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
        const regexBinanceID = /^\d{8,12}$/;
        if (regexBinanceEmail.test(destinoLimpio)) {
            esValido = true;
            correoExtraido = destinoLimpio;
        } else if (regexBinanceID.test(destinoLimpio)) {
            esValido = true;
        } else {
            mensajeErrorFormato = '❌ Cuenta, correo o Pay ID inválido para Binance Pay.';
        }
    } else if (metodoElegido === 'bybit' || metodoElegido === 'okx') {
        const regexEx = /^([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|\d{7,12})$/;
        if (regexEx.test(destinoLimpio)) {
            esValido = true;
            if (destinoLimpio.includes('@')) correoExtraido = destinoLimpio;
        } else {
            mensajeErrorFormato = `❌ Cuenta o correo inválido para ${metodoElegido.toUpperCase()}.`;
        }
} else if (metodoElegido === 'airtm') {
    const regexCorreoGeneral = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
    if (regexCorreoGeneral.test(destinoLimpio)) {
        esValido = true;
        correoExtraido = destinoLimpio;
    } else {
        mensajeErrorFormato = '❌ Para AirTM debe ingresar un correo electrónico válido.';
    }
} else if (['trc20', 'bep20', 'polygon'].includes(metodoElegido)) {
    if (destinoLimpio.length >= 20) {
        esValido = true;
    } else {
        mensajeErrorFormato = '❌ La dirección de monedero cripto es demasiado corta o inválida.';
    }
}

    if (!esValido) {
        return res.status(400).json({ success: false, message: mensajeErrorFormato });
    }

    const ahora = new Date().toLocaleString('es-VE', { timeZone: 'America/Caracas' });
    if (!correoExtraido && req.body && req.body.correo) {
      const cRaw = String(req.body.correo).trim().toLowerCase();
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cRaw)) correoExtraido = cRaw;
    }

    try {
        await db.run(
            'INSERT INTO metodos_pago (cedulaTitular, metodo, cuentaDestino, fechaRegistro, telefono) VALUES (?, ?, ?, ?, ?)',
            [cedulaLimpia, metodoElegido, cuentaDestino.trim(), ahora, telLimpio || null]
        );
  if (telLimpio) {
          const conflictoCedula = await db.get(
            'SELECT id, telefono FROM usuarios WHERE cedula = ? AND telefono != ? AND telefono != ?',
            [cedulaLimpia, telefono, telLimpio]
          );
          if (conflictoCedula) {
            return res.status(409).json({
              success: false,
              message: 'Esta cédula ya se encuentra vinculada a otro número de teléfono.'
            });
          }

          let usuarioActual = await db.get(
            'SELECT * FROM usuarios WHERE telefono = ? OR telefono = ? OR merchant_id = ?',
            [telefono, telLimpio, telefono]
          );

          if (!usuarioActual) {
            await db.run(
        'INSERT INTO usuarios (telefono, cedula, correo, metodoVinculado, exchange_vinculado, frase_vinculacion) VALUES (?, ?, ?, 1, ?, ?)',
        [telLimpio, cedulaLimpia, correoExtraido || null, metodoElegido, fraseVinculoLimpia]
      );
      const cedulaNum = cedulaLimpia.replace(/^[VEJG]/, '');
      const cedulasInvalidas = new Set([
        '1234567', '12345678', '12345670', '99999999', '11111111',
        '00000000', '99000001', '99000002', '99000003'
      ]);
      if (!cedulaLimpia || !/^[VEJG]\d{6,10}$/.test(cedulaLimpia)) {
        return res.status(400).json({
          success: false,
          message: 'La Cédula o RIF es obligatoria y debe tener formato válido (V, E, J, G).'
        });
      }
      if (cedulasInvalidas.has(cedulaNum) || /^(\d)\1{5,}$/.test(cedulaNum)) {
        return res.status(400).json({
          success: false,
          message: 'Cédula no válida o bloqueada por patrón de prueba.'
        });
      }
      if (!usuarioActual && telLimpio) {
        usuarioActual = await db.get("SELECT * FROM usuarios WHERE telefono = ? LIMIT 1", [telLimpio]);
      }
          } else {
            await db.run(
        'UPDATE usuarios SET metodoVinculado = 1, cedula = COALESCE(cedula, ?), correo = COALESCE(correo, ?), exchange_vinculado = ?, frase_vinculacion = ? WHERE id = ?',
        [cedulaLimpia, correoExtraido || null, metodoElegido, null, usuarioActual.id]
      );
          }

          if (usuarioActual && usuarioActual.id) {
            const walletExiste = await db.get('SELECT id FROM wallets WHERE user_id = ?', [usuarioActual.id]);
            if (!walletExiste) {
              await db.run('INSERT INTO wallets (user_id, usdt_balance) VALUES (?, 0.00)', [usuarioActual.id]);
            }
          }

            if (correoExtraido) {
                const htmlBienvenida = `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; color: #1f2937; max-width: 600px; margin: 0 auto; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background: #1d4ed8; color: #ffffff;">
    <tr>
      <td align="center" style="padding: 24px 20px;">
        <div style="font-size: 11px; font-weight: 700; letter-spacing: 0.8px; color: #bfdbfe; text-transform: uppercase; margin-bottom: 8px;">
          Esquema No Custodial · Cero Terceros
        </div>
        <div style="font-size: 24px; font-weight: 700; line-height: 1.2; color: #ffffff;">
          PagoMovil USDT
        </div>
        <div style="font-size: 13.5px; line-height: 1.45; color: #dbeafe; margin-top: 6px;">
          Aquí el único dueño de tu billetera y tu saldo eres tú.
        </div>
      </td>
    </tr>
  </table>
  <div style="padding: 22px 20px;">
    <p style="margin: 0 0 16px; font-size: 14px; line-height: 1.6; color: #374151;">
      Hola, tu vinculación en <strong>PagoMovil USDT</strong> se ha procesado correctamente. Desde el primer momento queremos que tengas total claridad sobre cómo opera la plataforma y cuál es tu autonomía sobre tus activos.
    </p>
    <div style="background: #f8fafc; border: 1px solid #dbeafe; border-left: 4px solid #2563eb; border-radius: 6px; padding: 14px 16px; margin-bottom: 16px;">
      <div style="font-size: 14.5px; font-weight: 700; color: #1e3a8a; margin-bottom: 6px;">
        1. Principio Esencial: Tú Controlas Tu Billetera y Tu Saldo
      </div>
      <p style="margin: 0 0 8px; font-size: 13.5px; line-height: 1.55; color: #334155;">
        Esta plataforma funciona como infraestructura tecnológica de enlace y gestión de acceso vinculada a tu número de teléfono. <strong>No actuamos como banco ni custodiamos fondos con promesa de custodia o recuperación centralizada.</strong>
      </p>
      <p style="margin: 0; font-size: 13.5px; line-height: 1.55; color: #334155;">
        Tu frase de respaldo de 12 palabras, tu clave privada y el control sobre tu saldo y método de destino son tuyos y de nadie más.
      </p>
    </div>
    <div style="background: #ffffff; border: 1px solid #e5e7eb; border-radius: 6px; padding: 14px 16px; margin-bottom: 16px;">
      <div style="font-size: 14.5px; font-weight: 700; color: #111827; margin-bottom: 8px;">
        2. Cómo Funciona la Operación Dentro de la Plataforma
      </div>
      <ol style="margin: 0; padding-left: 18px; font-size: 13.5px; line-height: 1.6; color: #374151;">
        <li style="margin-bottom: 6px;"><strong>Registro y acceso protegido:</strong> ingresas con tu teléfono, titularidad y PIN de seguridad para acceder a tu panel y gestionar tu perfil.</li>
        <li style="margin-bottom: 6px;"><strong>Respaldo personal de 12 palabras y clave privada:</strong> al validar tu respaldo, descargas y guardas en un lugar privado y seguro tu archivo/frase de 12 palabras y clave privada. Nunca compartas esos datos ni los dejes expuestos.</li>
        <li style="margin-bottom: 6px;"><strong>Vinculación de cuenta o método:</strong> asocias tu método o cuenta de destino para operar de forma ágil con referencia a tu número telefónico dentro del sistema.</li>
        <li style="margin-bottom: 6px;"><strong>Confirmación de compromiso y responsabilidad:</strong> al aceptar los términos en el panel, confirmas que comprendes la naturaleza no custodial del entorno y asumes la responsabilidad directa de tus credenciales y decisiones operativas.</li>
        <li><strong>Uso de tu panel (Natural / Comercial):</strong> desde tu panel puedes consultar el estado de tu cuenta, administrar tu PIN, revisar tus opciones disponibles y solicitar mejoras o funciones según corresponda.</li>
      </ol>
    </div>
    <div style="background: #fffbeb; border: 1px solid #fde68a; border-left: 4px solid #d97706; border-radius: 6px; padding: 14px 16px; margin-bottom: 18px;">
      <div style="font-size: 14.5px; font-weight: 700; color: #92400e; margin-bottom: 8px;">
        3. Términos, Condiciones y Reglas de Uso
      </div>
      <ul style="margin: 0; padding-left: 18px; font-size: 13.5px; line-height: 1.6; color: #451a03;">
        <li style="margin-bottom: 6px;"><strong>Responsabilidad exclusiva sobre respaldo y llaves:</strong> si pierdes, olvidas o expones tu frase de 12 palabras, clave privada o respaldo descargado, la plataforma no puede garantizar su recuperación. Guardar copias seguras fuera del alcance de terceros es tu obligación principal.</li>
        <li style="margin-bottom: 6px;"><strong>Seguridad del PIN y del acceso:</strong> tu PIN es personal e intransferible. Ningún operador legítimo debería solicitarte tu PIN completo ni tu frase de respaldo.</li>
        <li style="margin-bottom: 6px;"><strong>Verificación previa de datos:</strong> antes de confirmar cualquier operación o vinculación, revisa cuidadosamente los datos ingresados (teléfono, identificación, método o cuenta). Los errores de captura por parte del usuario son de su exclusiva responsabilidad.</li>
        <li style="margin-bottom: 6px;"><strong>Condiciones operativas y comisiones:</strong> las operaciones, límites y tarifas aplicables se muestran de forma transparente dentro de la plataforma y pueden ajustarse conforme a las condiciones del servicio.</li>
        <li><strong>Uso lícito y cumplimiento:</strong> te comprometes a utilizar la plataforma de manera lícita, veraz y conforme a las normas aplicables, absteniéndote de intentos de fraude, suplantación o uso indebido del sistema.</li>
      </ul>
    </div>
    <p style="margin: 0; text-align: center; font-size: 12px; color: #6b7280; line-height: 1.5;">
      Este correo es un aviso informativo automático de <strong>PagoMovil USDT</strong>.<br>
      Recuerda: aquí el único dueño de tu billetera y tu saldo eres tú.
    </p>
  </div>
</div>`;
                await enviarCorreoResend(correoExtraido, '¡Bienvenido a PagoMovil USDT! - Guía y Verificación Oficial', htmlBienvenida);
const telDestino = telLimpio || telefono || (usuarioActual && usuarioActual.telefono);
const pinUsado = (req.body && (req.body.pinSeguridad || req.body.pin)) || (usuarioActual && usuarioActual.pinSeguridad) || "";
if (telDestino && typeof enviarMensajeWhatsappSeguro === "function") {
  const msgWsp = pinUsado
    ? `✅ ¡Bienvenido a PagoMovil USDT! Tu vinculación quedó lista.\n• Cédula: ${cedulaLimpia || "N/A"}\n• Teléfono: ${telDestino || "N/A"}\n• Correo: ${correoExtraido || (usuarioActual && usuarioActual.correo) || "N/A"}\nDisfruta de la velocidad de un pago inmediato sin trabas y al momento. ¡Gracias por formar parte de nuestro equipo!`
    : `✅ ¡Bienvenido a PagoMovil USDT! Tu vinculación quedó lista.\n• Cédula: ${cedulaLimpia || "N/A"}\n• Teléfono: ${telDestino || "N/A"}\n• Correo: ${correoExtraido || (usuarioActual && usuarioActual.correo) || "N/A"}\nDisfruta de la velocidad de un pago inmediato sin trabas y al momento. ¡Gracias por formar parte de nuestro equipo!`;
  await Promise.resolve(enviarMensajeWhatsappSeguro(telDestino, msgWsp)).catch(() => {});
}
  }
}
res.json({ success: true, message: '¡Monedero/Cuenta de recepción validado con éxito! Ya estás en verde para operar.' });
    } catch (err) {
        console.error("Error guardando método de pago:", err.message);
        return res.status(500).json({ success: false, message: 'Error interno al registrar el método de pago.' });
    }
});

app.get('/api/historial/:telefono', limiterConsultasComercio, async (req, res) => {
    const busqueda = (req.params.telefono || '').trim();
    try {
        const rows = await db.all(
            `SELECT * FROM transacciones 
             WHERE telefonoEmisor = ? 
                OR telefonoDestino = ? 
                OR telefonoEmisor IN (SELECT merchant_id FROM usuarios WHERE telefono = ?)
                OR telefonoDestino IN (SELECT merchant_id FROM usuarios WHERE telefono = ?)
                OR (telefonoEmisor = 'EXTERNO_EXCHANGE' AND telefonoDestino = ?) 
             ORDER BY id DESC LIMIT 10`,
            [busqueda, busqueda, busqueda, busqueda, busqueda]
        );
        res.json({ 
            success: true, 
            transacciones: rows, 
            historial: rows,
            avisoAutolimpieza: "Mostrando las últimas 10 operaciones."
        });
    } catch (err) {
        console.error("Error consultando historial:", err.message);
        return res.status(500).json({ success: false, message: 'Error al consultar historial en la base de datos' });
    }
});
// ==========================================
// RUTA PARA OBTENER LA WALLET PERSONAL DEL USUARIO
// ==========================================
app.get('/api/usuario-wallet/:telefono', async (req, res) => {
    const telefono = (req.params.telefono || '').trim();
    try {
      const user = await db.get('SELECT assigned_wallet, respaldo_completado, compromiso_frases_aceptado, usuario_reconocido_verificado FROM usuarios WHERE telefono = ? OR merchant_id = ?', [telefono, telefono]);
      const flags = { respaldado: !!(user && +user.respaldo_completado === 1), compromiso_aceptado: !!(user && +user.compromiso_frases_aceptado === 1), usuario_reconocido_verificado: !!(user && +user.usuario_reconocido_verificado === 1) };
      if (!user || !user.assigned_wallet) {
        const nueva = generarWalletIndividual();
        await db.run('UPDATE usuarios SET assigned_wallet = ?, private_key = NULL WHERE telefono = ? OR merchant_id = ?', [nueva.address, telefono, telefono]);
        return res.json({ success: true, wallet: nueva.address, ...flags });
      }
      res.json({ success: true, wallet: user.assigned_wallet, ...flags });
    } catch (err) {
        console.error("Error obteniendo wallet personal:", err.message);
        res.status(500).json({ success: false, message: 'Error interno al obtener la wallet' });
    }
});

app.get('/api/wallet-backup/status/:telefono', async (req, res) => {
  const telefono = String(req.params.telefono || '').trim();
  if (!telefono) return res.json({ success: true, respaldado: false });
  try {
      const row = await db.get('SELECT respaldo_completado, compromiso_frases_aceptado, usuario_reconocido_verificado FROM usuarios WHERE telefono = ? OR merchant_id = ?', [telefono, telefono]);
      res.json({ success: true, respaldado: !!(row && +row.respaldo_completado === 1), compromiso_aceptado: !!(row && +row.compromiso_frases_aceptado === 1), usuario_reconocido_verificado: !!(row && +row.usuario_reconocido_verificado === 1) });
  } catch (err) {
    res.status(500).json({ success: false, respaldado: false, message: 'Error consultando estado de respaldo' });
  }
});

// ==========================================
// RUTA DE ENVÍO DE CÓDIGO POR WHATSAPP
// ==========================================

// === PRUEBA HUMANA (CAPTCHA ALFANUMÉRICO DE UN SOLO USO) ===
const retosCaptcha = new Map();
const ALFABETO_CAPTCHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generarCodigoCaptcha(longitud = 5) {
  let out = '';
  for (let i = 0; i < longitud; i++) {
    out += ALFABETO_CAPTCHA[Math.floor(Math.random() * ALFABETO_CAPTCHA.length)];
  }
  return out;
}

function limpiarRetosVencidos() {
  const ahora = Date.now();
  for (const [id, item] of retosCaptcha.entries()) {
    if (ahora - item.creadoEn > 120 * 60 * 1000) {
      retosCaptcha.delete(id);
    }
  }
}

app.get('/api/captcha-reto', (req, res) => {
  limpiarRetosVencidos();
  const retoId = 'c_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  const codigo = generarCodigoCaptcha(5);
  retosCaptcha.set(retoId, { codigo, creadoEn: Date.now() });
  res.json({ success: true, retoId, codigo });
});

function consumirYValidarReto(retoId, codigoHumano) {
  limpiarRetosVencidos();
  if (!retoId || !codigoHumano) return false;
  const key = String(retoId).trim();
  const item = retosCaptcha.get(key);
  if (!item) return false;
  const ok = item.codigo === String(codigoHumano).trim().toUpperCase();
  if (ok) {
    item.validadoEn = Date.now();
  }
  return ok;
}

app.post('/api/enviar-codigo', limiterPagos, async (req, res) => {
    let telefono = (req.body.telefono || '').trim();
    const pinSeguridad = (req.body.pinSeguridad || '').trim();
    const cedulaRaw = (req.body.cedulaTitular || req.body.cedula || '').trim().toUpperCase();
    const cedulaLimpia = cedulaRaw.replace(/-/g, '');

  const retoId = req.body.retoId || '';
  const codigoHumano = req.body.codigoHumano || '';
  const esEnvioNormal = Boolean(req.body.esEnvioNormal);
  if (!esEnvioNormal && !consumirYValidarReto(retoId, codigoHumano)) {
    return res.status(400).json({
      success: false,
      message: 'Prueba humana inválida o vencida. Escribe el código de letras y números mostrado.'
    });
  }
    
    if (!telefono || !pinSeguridad) {
        return res.status(400).json({ success: false, message: 'El teléfono y el PIN de seguridad son obligatorios.' });
    }

    const telefonoLimpio = telefono.replace(/\D/g, '');
    const regexMovilVenezuela = /^0?(412|414|424|416|426)\d{7}$/;
    
    if (!regexMovilVenezuela.test(telefonoLimpio)) {
        return res.status(400).json({ 
            success: false, 
            message: '❌ Prefijo o número móvil inválido. En Venezuela solo se permiten operadoras oficiales.' 
        });
    }
      if (/(\d)\1{6,}/.test(telefonoLimpio) || /(1234567|0001234|12345678)/.test(telefonoLimpio)) { return res.status(400).json({ success: false, message: 'Número móvil no válido o de prueba rechazado.' }); }

    try {
            let usuarioExistente = await db.get('SELECT * FROM usuarios WHERE telefono = ? OR merchant_id = ?', [telefono, telefono]);
      const codigoVerificacion = Math.floor(100000 + Math.random() * 900000).toString();

      if (usuarioExistente) {
        let pinValido = false;
        if (pinSeguridad.length === 6) {
          const registroOTP = codigosRecuperacion.get(usuarioExistente.telefono);
          if (registroOTP && registroOTP.otp === pinSeguridad && (Date.now() - registroOTP.timestamp <= 20 * 60 * 1000)) {
            pinValido = true;
            codigosRecuperacion.delete(usuarioExistente.telefono);
          }
        }
        if (!pinValido && !usuarioExistente.pinSeguridad && /^\d{4}$/.test(pinSeguridad)) {
          await db.run('UPDATE usuarios SET pinSeguridad = ? WHERE id = ?', [pinSeguridad, usuarioExistente.id]);
          usuarioExistente.pinSeguridad = pinSeguridad;
          pinValido = true;
        }
        if (!pinValido && usuarioExistente.pinSeguridad && usuarioExistente.pinSeguridad === pinSeguridad) {
          pinValido = true;
        }
        if (!pinValido) {
          return res.status(401).json({
            success: false,
            message: 'Acceso denegado. Este número ya está registrado y el PIN de seguridad es incorrecto.'
          });
        }
        if (cedulaLimpia && !/^[VEJG]\d{6,10}$/.test(cedulaLimpia)) {
          return res.status(400).json({
            success: false,
            message: 'Formato de Cédula o RIF inválido (V, E, J, G).'
          });
        }
        const cedulaActual = (usuarioExistente.cedula || '').trim().toUpperCase().replace(/-/g, '');
        if (cedulaActual && cedulaLimpia && cedulaActual !== cedulaLimpia) {
          return res.status(403).json({
            success: false,
            message: 'La Cédula o RIF ingresada no coincide con el titular registrado para este número.'
          });
        }
        if (!cedulaActual && cedulaLimpia) {
          await db.run('UPDATE usuarios SET cedula = ? WHERE id = ?', [cedulaLimpia, usuarioExistente.id]);
          usuarioExistente.cedula = cedulaLimpia;
        }

        const mensajeLogin = `⭐ *PAGO MÓVIL USDT | BIENVENIDA VIP* ⭐

Estimado usuario, le damos la más cordial bienvenida a una experiencia de nivel superior en *Pago Móvil USDT*. Su línea *${telefono}* ha sido validada con éxito.

🔐 *Su código de verificación:* *${codigoVerificacion}*

A continuación, ingrese al siguiente panel para recibir su respaldo y completar los pasos de vinculación con total seguridad y respaldo.`;
        try {
          await enviarMensajeWhatsappSeguro(telefono, mensajeLogin);
        } catch (waErr) {
          console.error('Aviso WhatsApp no bloqueante en /api/enviar-codigo (login):', waErr && waErr.message ? waErr.message : waErr);
        }

        return res.json({
          success: true,
          message: '¡Acceso autorizado y código enviado por WhatsApp con éxito!'
        });
      } else {
        if (cedulaLimpia && !/^[VEJG]\d{6,10}$/.test(cedulaLimpia)) {
          return res.status(400).json({
            success: false,
            message: 'Formato de Cédula o RIF inválido (V, E, J, G).'
          });
        }
        if (!/^\d{4,6}$/.test(pinSeguridad)) {
          return res.status(400).json({
            success: false,
            message: 'El PIN de seguridad debe tener entre 4 y 6 dígitos.'
          });
        }

      const nuevoId = Math.floor(Date.now() / 1000) * 1000 + Math.floor(Math.random() * 900 + 100);
        await db.run(
          'INSERT INTO usuarios (id, telefono, pinSeguridad, cedula, metodoVinculado) VALUES (?, ?, ?, ?, ?)',
          [nuevoId, telefono, pinSeguridad, cedulaLimpia || null, 0]
        );
      usuarioExistente = await db.get('SELECT * FROM usuarios WHERE telefono = ?', [telefono]);

        const mensajeRegistro = `⭐ *Pago Móvil USDT* — Bienvenido

Su registro fue iniciado con éxito para la línea *${telefono}*.

🔐 *Código de verificación:* *${codigoVerificacion}*

Pase al siguiente panel para recibir su respaldo y completar los pasos de vinculación.`;
        try {
          await enviarMensajeWhatsappSeguro(telefono, mensajeRegistro);
        } catch (waErr) {
          console.error('Aviso WhatsApp no bloqueante en /api/enviar-codigo (registro):', waErr && waErr.message ? waErr.message : waErr);
        }

        return res.json({
          success: true,
          message: 'Bienvenido a Pago Móvil USDT, su registro fue exitoso y código enviado con éxito. Recibe tu respaldo en el siguiente panel y completa los pasos que te dicta la plataforma para quedar vinculado.'
        });
      }
      } catch (err) {
      console.error('Error en POST /api/enviar-codigo:', err);
      return res.status(500).json({ success: false, message: 'Error interno al procesar la solicitud.' });
    }
  });

const COSTO_UPGRADE_COMERCIAL = 5.00;

const procesarUpgradeComercialHandler = async (req, res) => {
  const telefono = String(req.body.telefono || req.body.userPhone || '').trim();
  const accountType = String(req.body.accountType || 'comercial').trim().toLowerCase();

  if (!telefono) {
    return res.status(400).json({ success: false, message: 'Faltan datos requeridos.' });
  }

  try {
    const usuario = await db.get(
      'SELECT id, telefono, accountType, merchant_id FROM usuarios WHERE telefono = ? OR merchant_id = ? LIMIT 1',
      [telefono, telefono]
    );
    if (!usuario) {
      return res.status(404).json({ success: false, message: 'Usuario no encontrado.' });
    }

    const wallet = await db.get(
      'SELECT id, usdt_balance FROM wallets WHERE user_id = ? LIMIT 1',
      [usuario.id]
    );
    const saldoActual = Number(wallet ? wallet.usdt_balance : 0) || 0;

    if (saldoActual < COSTO_UPGRADE_COMERCIAL) {
      return res.status(400).json({
        success: false,
        message: `Saldo insuficiente. Se requieren ${COSTO_UPGRADE_COMERCIAL.toFixed(2)} USDT para pasar a cuenta comercial.`
      });
    }

    const nuevoLimite = accountType === 'comercial' || accountType === 'emprendedor' ? 999999.00 : 1000.00;
    const ahora = new Date().toLocaleString('es-VE', { timeZone: 'America/Caracas' });

    await db.run(
      'UPDATE wallets SET usdt_balance = usdt_balance - ? WHERE user_id = ?',
      [COSTO_UPGRADE_COMERCIAL, usuario.id]
    );

    const resultado = await db.run(
      'UPDATE usuarios SET accountType = ?, dailyLimit = ?, upgradedAt = ? WHERE id = ?',
      [accountType, nuevoLimite, ahora, usuario.id]
    );

    if (resultado.changes === 0) {
      await db.run(
        'UPDATE wallets SET usdt_balance = usdt_balance + ? WHERE user_id = ?',
        [COSTO_UPGRADE_COMERCIAL, usuario.id]
      );
      return res.status(404).json({ success: false, message: 'No se pudo actualizar la cuenta.' });
    }

    const walletActualizada = await db.get(
      'SELECT usdt_balance FROM wallets WHERE user_id = ? LIMIT 1',
      [usuario.id]
    );

    return res.json({
      success: true,
      message: `¡Cuenta actualizada a ${accountType.toUpperCase()}! Se descontaron ${COSTO_UPGRADE_COMERCIAL.toFixed(2)} USDT.`,
      saldoUSDT: Number(walletActualizada ? walletActualizada.usdt_balance : 0)
    });
  } catch (err) {
    console.error('Error en procesarUpgradeComercialHandler:', err);
    return res.status(500).json({ success: false, message: 'Error interno al procesar el upgrade comercial.' });
  }
};

app.post('/api/solicitar-comercial', limiterPagos, procesarUpgradeComercialHandler);
app.post('/api/upgrade-comercial', limiterPagos, procesarUpgradeComercialHandler);
app.post('/api/upgrade-account', limiterPagos, procesarUpgradeComercialHandler);

// ==========================================================================


// ==========================================
// PROCESAR RETIRO DESDE LA WALLET INDIVIDUAL
// ==========================================
async function procesarRetiroHandler(req, res) {
  let txAbierta = false;
  try {
    const { telefono, pin, direccionDestino, monto, txHash } = req.body || {};

    if (!telefono || !direccionDestino || monto === undefined || monto === null) {
      return res.status(400).json({
        success: false,
        message: "Faltan datos obligatorios para el retiro (teléfono, dirección o monto)."
      });
    }

    const dirLimpia = String(direccionDestino).trim();
    if (!/^0x[a-fA-F0-9]{40}$/.test(dirLimpia)) {
      return res.status(400).json({
        success: false,
        message: "Dirección de destino inválida para Polygon (debe ser 0x + 40 hex)."
      });
    }

    const montoNum = Number(monto);
    const COMISION = 1.0;
    const montoNeto = montoNum - COMISION;

    if (!Number.isFinite(montoNum) || montoNum <= 0 || montoNeto <= 0) {
      return res.status(400).json({
        success: false,
        message: "El monto del retiro debe ser numérico y superior a la comisión ($1.00)."
      });
    }

    const usuario = await db.get("SELECT * FROM usuarios WHERE telefono = ?", [String(telefono).trim()]);
    if (!usuario) {
      return res.status(404).json({ success: false, message: "Usuario no encontrado en la plataforma." });
    }

    if (usuario.pinSeguridad && usuario.pinSeguridad !== String(pin || "").trim()) {
      return res.status(401).json({ success: false, message: "PIN incorrecto." });
    }

    const hashLimpio = typeof txHash === "string" ? txHash.trim().toLowerCase() : "";
  if (!/^0x[a-f0-9]{64}$/.test(hashLimpio)) {
    return res.status(400).json({
      success: false,
      message: "Debes proporcionar un txHash válido de Polygon (0x + 64 hex) para procesar el retiro."
    });
  }
  const hashExistente = await db.get(
    "SELECT id FROM transacciones WHERE LOWER(reference_hash) = ? LIMIT 1",
    [hashLimpio]
  );
  if (hashExistente) {
    return res.status(409).json({
      success: false,
      message: "Ese txHash ya fue registrado en otra operación."
    });
  }
  const verif = await verificarHashPolygonEnBlockchain(hashLimpio, montoNeto);
  if (!verif || !verif.valido) {
    return res.status(400).json({
      success: false,
      message: (verif && verif.mensaje) || "No se pudo verificar el txHash en Polygon."
    });
  }
  const hashVerificado = hashLimpio;
      const usrWallet = await db.get("SELECT assigned_wallet FROM usuarios WHERE id = ? LIMIT 1", [usuario.id]);
      const walletOrigen = (usuario.assigned_wallet || (usrWallet && usrWallet.assigned_wallet) || "").trim();
      const checkPolygonRetiro = await consultarSaldoUsdtPolygon(walletOrigen);
      if (!checkPolygonRetiro || !checkPolygonRetiro.ok) {
        return res.status(400).json({
          success: false,
          message: (checkPolygonRetiro && checkPolygonRetiro.mensaje) || "No se pudo consultar el saldo USDT on-chain de la cartera asignada."
        });
      }
      if (Number(checkPolygonRetiro.saldo) < montoNum) {
        return res.status(400).json({
          success: false,
          message: `Saldo on-chain insuficiente en Polygon (${Number(checkPolygonRetiro.saldo).toFixed(2)} USDT disponibles para retirar ${montoNum.toFixed(2)} USDT).`
        });
      }

  const estadoRetiro = "VERIFICADA";

  const referenciaRetiro = "RET-" + Date.now() + "-" + Math.floor(100000 + Math.random() * 900000);
    const fechaHoraRetiro = new Date().toLocaleString("es-VE", { timeZone: "America/Caracas" });

    await db.exec("BEGIN IMMEDIATE TRANSACTION");
    txAbierta = true;

    const walletAntes = await db.get(
      "SELECT usdt_balance FROM wallets WHERE user_id = ? LIMIT 1",
      [usuario.id]
    );
    if (!walletAntes) {
      await db.exec("ROLLBACK");
      txAbierta = false;
      return res.status(404).json({ success: false, message: "Monedero no encontrado para este usuario." });
    }

    const saldoAnterior = Number(walletAntes.usdt_balance || 0);
    const updateRes = await db.run(
      "UPDATE wallets SET usdt_balance = usdt_balance - ? WHERE user_id = ? AND usdt_balance >= ?",
      [montoNum, usuario.id, montoNum]
    );

    if (!updateRes || updateRes.changes === 0) {
      await db.exec("ROLLBACK");
      txAbierta = false;
      return res.status(400).json({ success: false, message: "Saldo insuficiente en tu monedero." });
    }

    await db.run(
      "INSERT INTO transacciones (referencia, monto, telefonoEmisor, telefonoDestino, reference_hash, fechaHora) VALUES (?, ?, ?, ?, ?, ?)",
      [referenciaRetiro, montoNum, usuario.telefono, dirLimpia, hashVerificado, fechaHoraRetiro]
    );

    await db.exec("COMMIT");
    txAbierta = false;

    const saldoRestante = Number(Math.max(0, saldoAnterior - montoNum).toFixed(2));

    if (typeof notificarRespaldoPendienteSiAplica === "function") {
      await notificarRespaldoPendienteSiAplica(
        (req.body && (req.body.userId || req.body.user_id)) || usuario.id
      );
    }

    return res.json({
      success: true,
      estado: estadoRetiro,
      verificadoEnRed: estadoRetiro === "VERIFICADA",
      message: estadoRetiro === "VERIFICADA"
        ? "Retiro de " + montoNeto.toFixed(2) + " USDT verificado en Polygon."
        : "Retiro de " + montoNeto.toFixed(2) + " USDT registrado como pendiente de hash real.",
      referencia: referenciaRetiro,
      txHash: hashVerificado,
      hashRetiro: hashVerificado,
      montoSolicitado: Number(montoNum.toFixed(2)),
      comision: Number(COMISION.toFixed(2)),
      montoNeto: Number(montoNeto.toFixed(2)),
      saldoAnterior: Number(saldoAnterior.toFixed(2)),
      saldoRestante,
      walletOrigen: usuario.assigned_wallet || null,
      direccionDestino: dirLimpia,
      fechaHora: fechaHoraRetiro
    });
  } catch (error) {
    if (txAbierta) {
      try { await db.exec("ROLLBACK"); } catch (_) {}
    }
    console.error("Error en procesarRetiroHandler:", error);
    return res.status(500).json({
      success: false,
      message: "Error en el servidor al procesar el retiro: " + error.message
    });
  }
}

// PROCESAMIENTO DE ENVÍOS DE PAGO ENTRE USUARIOS
// ==========================================
const enviarPagoHandler = async (req, res) => {
    try {
        const { telefonoEmisor, pinSeguridad, telefonoDestino, telefonoComercio, monto } = req.body;
    const destinoFinal = (telefonoDestino || telefonoComercio || "").trim();

        if (!telefonoEmisor || !pinSeguridad || !destinoFinal || !monto) {
            return res.status(400).json({ success: false, message: 'Faltan datos obligatorios para el envío.' });
        }

        const montoNum = parseFloat(monto);
        if (isNaN(montoNum) || montoNum <= 0) {
            return res.status(400).json({ success: false, message: 'Monto de pago inválido.' });
        }

        // 1. Validar emisor y PIN
        const emisor = await db.get('SELECT * FROM usuarios WHERE telefono = ? OR merchant_id = ?', [telefonoEmisor, telefonoEmisor]);
        if (!emisor || emisor.pinSeguridad !== pinSeguridad) {
            return res.status(400).json({ success: false, message: 'PIN incorrecto o emisor no encontrado.' });
        }

        // 2. Validar saldo del emisor en la tabla wallets
        const walletEmisor = await db.get('SELECT * FROM wallets WHERE user_id = ?', [emisor.id]);
        if (!walletEmisor || walletEmisor.usdt_balance < montoNum) {
            return res.status(400).json({ success: false, message: 'Saldo insuficiente en tu monedero para realizar el envío.' });
        }

        // 3. Validar destinatario (puede ser teléfono o merchant_id)
        const receptor = await db.get('SELECT * FROM usuarios WHERE telefono = ? OR merchant_id = ?', [destinoFinal, destinoFinal]);
        if (!receptor) {
            return res.status(400).json({ success: false, message: 'El usuario destinatario no existe en la plataforma.' });
        }

        if (emisor.id === receptor.id) {
            return res.status(400).json({ success: false, message: 'No puedes hacerte un envío a ti mismo.' });
        }

        let walletReceptor = await db.get('SELECT * FROM wallets WHERE user_id = ?', [receptor.id]);
        if (!walletReceptor) {
            const nuevaW = await db.run('INSERT INTO wallets (user_id, usdt_balance) VALUES (?, 0.00)', [receptor.id]);
            walletReceptor = { id: nuevaW.lastID, usdt_balance: 0.00 };
        }

        // 4. Ejecutar transferencia de saldos localmente de forma atómica
        await db.run('UPDATE wallets SET usdt_balance = usdt_balance - ? WHERE user_id = ?', [montoNum, emisor.id]);
        await db.run('UPDATE wallets SET usdt_balance = usdt_balance + ? WHERE user_id = ?', [montoNum, receptor.id]);

        const referenciaPago = 'PAY-' + Math.floor(100000 + Math.random() * 900000);
        const ahora = new Date().toLocaleString('es-VE', { timeZone: 'America/Caracas' });

        // Registrar transacción
        await db.run(
            'INSERT INTO transacciones (referencia, monto, telefonoEmisor, telefonoDestino, fechaHora) VALUES (?, ?, ?, ?, ?)',
            [referenciaPago, montoNum, emisor.telefono, receptor.telefono, ahora]
        );

        // Notificar por WhatsApp opcionalmente si está disponible
        await enviarMensajeWhatsappSeguro(
          receptor.telefono,
          `🟢 *PAGO RECIBIDO*

Monto: ${montoNum.toFixed(2)} USDT
De: ${emisor.telefono}
Ref: ${referenciaPago}`
        );
        await enviarMensajeWhatsappSeguro(
          emisor.telefono,
          `🔴 *PAGO ENVIADO*

Monto: ${montoNum.toFixed(2)} USDT
Para: ${receptor.telefono}
Ref: ${referenciaPago}`
        );

    await notificarRespaldoPendienteSiAplica(req.body && (req.body.userId || req.body.user_id) || (usuario && usuario.id));
        return res.json({
            success: true,
            message: `¡Pago de $${montoNum.toFixed(2)} USDT enviado con éxito!`,
            referencia: referenciaPago
        });

    } catch (err) {
        console.error("Error procesando envío de pago:", err);
        return res.status(500).json({ success: false, message: 'Error interno procesando el pago: ' + err.message });
    }
};


// ==========================================
// RECARGA DIRECTA A LA WALLET PERSONAL (SIN HASHES)
// ==========================================
const logicaRecargaHandler = async (req, res) => {
    let phoneNumber = (req.body.phoneNumber || req.body.telefono || req.body.phone || '').trim();
    let amount = req.body.amount || req.body.monto || req.body.cantidad || req.body.valor;

    const procesarConTelefono = async (telObjetivo) => {
        const montoLimpio = parseFloat(amount);

        if (!amount) {
            return res.status(400).json({ success: false, message: 'El monto de recarga es obligatorio.' });
        }

        if (isNaN(montoLimpio) || montoLimpio < MONTO_MINIMO_RECARGA) {
            return res.status(400).json({ success: false, message: `Monto mínimo de recarga: $${MONTO_MINIMO_RECARGA.toFixed(2)} USDT.` });
        }

        try {
            const comisionAplicar = calcularComisionRecarga(montoLimpio);
            const montoNetoAcreditar = montoLimpio - comisionAplicar;

            let wallet = await db.get(`
                SELECT wallets.id, wallets.usdt_balance, usuarios.telefono 
                FROM usuarios 
                LEFT JOIN wallets ON wallets.user_id = usuarios.id 
                WHERE usuarios.telefono = ? OR usuarios.merchant_id = ?
            `, [telObjetivo, telObjetivo]);

            let walletId;
            let saldoActual = 0.00;
            let telReal = telObjetivo;

            if (wallet && wallet.id) {
                walletId = wallet.id;
                saldoActual = wallet.usdt_balance;
                telReal = wallet.telefono;
            } else {
                const user = await db.get('SELECT id, telefono FROM usuarios WHERE telefono = ? OR merchant_id = ?', [telObjetivo, telObjetivo]);
                if (!user) return res.status(400).json({ success: false, error: `Destinatario no registrado.` });
                const newW = await db.run('INSERT INTO wallets (user_id, usdt_balance) VALUES (?, 0.00)', [user.id]);
                walletId = newW.lastID;
                telReal = user.telefono;
            }

                const userWalletInfo = await db.get('SELECT id, telefono, assigned_wallet FROM usuarios WHERE telefono = ? OR merchant_id = ? LIMIT 1', [telObjetivo, telObjetivo]);
if (!userWalletInfo || !userWalletInfo.assigned_wallet) {
  return res.status(400).json({ success: false, message: '❌ No tienes una cartera Polygon asignada para verificar depósitos reales.' });
}
const checkPolygon = await consultarSaldoUsdtPolygon(userWalletInfo.assigned_wallet);
if (!checkPolygon.ok) {
  return res.status(400).json({ success: false, message: `❌ ${checkPolygon.mensaje}` });
}
if (checkPolygon.saldo < montoLimpio) {
  return res.status(400).json({ success: false, message: `❌ Saldo insuficiente en tu cartera Polygon (${checkPolygon.saldo.toFixed(2)} USDT disponibles; necesitas al menos ${montoLimpio.toFixed(2)} USDT).`, saldoPolygon: checkPolygon.saldo });
}
const refPolygon = `POLY-${userWalletInfo.assigned_wallet.slice(-6).toUpperCase()}-${Date.now().toString().slice(-6)}`;

    const nuevoSaldo = saldoActual + montoNetoAcreditar;
// dup_removed: const refPolygon = 'REC-' + Math.floor(100000 + Math.random() * 900000);
            const ahora = new Date().toLocaleString('es-VE', { timeZone: 'America/Caracas' });

            // Actualizar balance y registrar la transacción sin depender de hashes
            await db.run('UPDATE wallets SET usdt_balance = ? WHERE id = ?', [nuevoSaldo, walletId]);
            await db.run(`
                INSERT INTO transacciones (referencia, monto, telefonoEmisor, destinoFinal, reference_hash, fechaHora) 
                VALUES (?, ?, ?, ?, ?, ?)
            `, [refPolygon, montoLimpio, userWalletInfo.assigned_wallet, telReal, refPolygon, ahora]);
            
            await db.run(
                'INSERT INTO comisiones (tipo, monto, referencia, fechaHora) VALUES (?, ?, ?, ?)',
                ['binance', comisionAplicar, refPolygon, ahora]
            );

            await enviarMensajeWhatsappSeguro(telReal, `¡RECARGA ACREDITADA CON ÉXITO! 📥
Monto: $${montoLimpio.toFixed(2)}
Acreditado: $${montoNetoAcreditar.toFixed(2)}
Ref: ${refPolygon}`);

            res.json({ 
                success: true, 
                message: `¡Recarga de $${montoLimpio.toFixed(2)} USDT procesada! Acreditados $${montoNetoAcreditar.toFixed(2)}. Ref: ${refPolygon}`,
                montoAcreditado: montoNetoAcreditar.toFixed(2),
                comisionAplicada: comisionAplicar.toFixed(2),
                referencia: refPolygon
            });
        } catch (err) {
            console.error("Error en recarga directa:", err.message);
            return res.status(500).json({ success: false, error: "Error procesando recarga en la base de datos" });
        }
    };

    if (!phoneNumber) {
        const rowUser = await db.get('SELECT telefono FROM usuarios ORDER BY id DESC LIMIT 1');
        if (rowUser && rowUser.telefono) await procesarConTelefono(rowUser.telefono);
        else return res.status(400).json({ success: false, message: 'No hay usuarios registrados.' });
    } else {
        await procesarConTelefono(phoneNumber);
    }
};

app.post('/api/enviar-pago', limiterPagos, enviarPagoHandler);
app.post('/procesar-pago', limiterPagos, enviarPagoHandler);
app.post('/api/procesar-retiro', limiterPagos, procesarRetiroHandler);
app.post('/api/recargar', limiterPagos, logicaRecargaHandler);
app.post('/recargar', limiterPagos, logicaRecargaHandler);

// ==========================================
// MANTENIMIENTO AUTOMÁTICO
// ==========================================
setInterval(async () => {
    try {
        if (db) {
            await db.run("DELETE FROM transacciones WHERE fechaHora < datetime('now', '-60 days')");
            await db.run("VACUUM;");
        }
    } catch (e) {}
}, 24 * 60 * 60 * 1000);

const PORT = process.env.PORT || 3000;

app.post("/api/bot-recuperacion/validar-y-reactivar", limiterPagos, async (req,res)=>{ try{ const correoIngresado=String(req.body.correo||"").trim().toLowerCase(); const cedulaIngresada=String(req.body.cedula||"").trim(); const pinAnterior=String(req.body.pinAnterior||"").trim(); const nuevoTelefonoLimpio=req.body.nuevoTelefono?String(req.body.nuevoTelefono).replace(/\D/g,""):""; const nuevoPinLimpio=req.body.nuevoPin?String(req.body.nuevoPin).trim():""; if(!correoIngresado||!cedulaIngresada||!pinAnterior) return res.status(400).json({success:false,message:"Faltan datos"}); if(nuevoPinLimpio&&!/^\d{4}$/.test(nuevoPinLimpio)) return res.status(400).json({success:false,message:"PIN de 4 dígitos"}); const usuario=await db.get("SELECT * FROM usuarios WHERE cedula=? AND lower(trim(correo))=?",[cedulaIngresada,correoIngresado]); if(!usuario) return res.status(404).json({success:false,message:"No coincide cédula y correo"}); const histMatch=await db.get("SELECT id FROM pin_historial WHERE user_id=? AND pin_valor=? LIMIT 1",[usuario.id,pinAnterior]); const pinValido=(usuario.pinSeguridad&&String(usuario.pinSeguridad).trim()===pinAnterior)||Boolean(histMatch); if(!pinValido) return res.status(401).json({success:false,message:"PIN anterior no coincide"}); const pinActivacion=nuevoPinLimpio||String(Math.floor(100000+Math.random()*900000)); await db.run("UPDATE usuarios SET pinSeguridad=? WHERE id=?",[pinActivacion,usuario.id]); await db.run("INSERT INTO pin_historial (user_id,pin_valor,creado_en) VALUES (?,?,datetime('now'))",[usuario.id,pinActivacion]); let telefonoFinal=usuario.telefono; if(nuevoTelefonoLimpio&&nuevoTelefonoLimpio!==usuario.telefono){ const conf=await db.get("SELECT id FROM usuarios WHERE telefono=? AND id!=?",[nuevoTelefonoLimpio,usuario.id]); if(conf) return res.status(409).json({success:false,message:"Teléfono en uso"}); await db.run("UPDATE usuarios SET telefono=? WHERE id=?",[nuevoTelefonoLimpio,usuario.id]); telefonoFinal=nuevoTelefonoLimpio; } const w=await db.get("SELECT assigned_wallet,usdt_balance FROM wallets w LEFT JOIN usuarios u ON u.id=w.user_id WHERE w.user_id=?",[usuario.id]); if(typeof enviarCorreoResend==="function"){ await enviarCorreoResend(correoIngresado,"Reactivación Autorizada - PagoMóvil USDT","<p>Acceso reactivado. Código: <b>"+pinActivacion+"</b>. Cartera y saldo intactos.</p>"); } return res.json({success:true,reactivado:true,userId:usuario.id,telefono:telefonoFinal,assigned_wallet:(w&&w.assigned_wallet)||usuario.assigned_wallet||null,usdt_balance:w?w.usdt_balance:0}); }catch(e){ console.error(e); return res.status(500).json({success:false,message:"Error interno"}); } });


const backupReminderSentAt = new Map();

async function notificarRespaldoPendienteSiAplica(userId) {
  try {
    if (!userId) return;
    const row = await db.get(
      "SELECT u.id, u.telefono, u.respaldo_completado, COALESCE(w.usdt_balance, 0) AS usdt_balance FROM usuarios u LEFT JOIN wallets w ON w.user_id = u.id WHERE u.id = ? LIMIT 1",
      [userId]
    );
    if (!row || !row.telefono) return;
    if (Number(row.respaldo_completado || 0) === 1) return;
    if (Number(row.usdt_balance || 0) <= 0) return;

    const key = String(row.id);
    const lastSent = backupReminderSentAt.get(key) || 0;
    const oneDayMs = 24 * 60 * 60 * 1000;
    if (Date.now() - lastSent < oneDayMs) return;

    backupReminderSentAt.set(key, Date.now());
    const msg =
      "Gracias por formar parte de nuestra plataforma. Te agradecemos que descargues tu frase de 12 palabras y la guardes en un lugar seguro, ya que no podemos ayudarte a recuperarla en vista de que usted es el único dueño de su dinero.";

    if (typeof enviarMensajeWhatsappSeguro === "function") {
      await Promise.resolve(enviarMensajeWhatsappSeguro(row.telefono, msg)).catch(() => {});
    }
  } catch (e) {
    console.error("Error en notificarRespaldoPendienteSiAplica:", e);
  }
}

// === WALLET_BACKUP_OTP_ENDPOINTS ===
const crypto = require("crypto");
const walletBackupOtps = new Map();
const adminWhatsappDestino = String(process.env.ADMIN_WHATSAPP || process.env.ADMIN_PHONE || "").trim();

function normCedula(v) {
  return String(v || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}
function normCorreo(v) {
  return String(v || "").trim().toLowerCase();
}

app.post("/api/wallet-backup/request-code", async (req, res) => {
  try {
    const cedulaInput = normCedula(req.body && req.body.cedula);
    const correoInput = normCorreo(req.body && req.body.correo);
    const telefonoSession = String((req.body && req.body.telefono) || (req.session && req.session.telefono) || "").trim();

    if (!cedulaInput || !correoInput) {
      return res.status(400).json({ success: false, message: "Paso 1: Ingresa tu cédula y tu correo para solicitar el código." });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correoInput)) {
      return res.status(400).json({ success: false, message: "Ingresa un correo electrónico válido para continuar." });
    }

    let user = null;
    if (telefonoSession) {
      user = await db.get(
        "SELECT id, telefono, cedula, correo, assigned_wallet, respaldo_completado FROM usuarios WHERE telefono = ? LIMIT 1",
        [telefonoSession]
      );
    }
    if (!user) {
      user = await db.get(
        "SELECT id, telefono, cedula, correo, assigned_wallet, respaldo_completado FROM usuarios WHERE UPPER(REPLACE(REPLACE(TRIM(cedula), '-', ''), ' ', '')) = ? LIMIT 1",
        [cedulaInput]
      );
    }

    if (!user) {
      return res.status(404).json({ success: false, message: "No se encontró la cuenta registrada. Revisa tu cédula o completa primero el registro." });
    }

    if (user.cedula && normCedula(user.cedula) !== cedulaInput) {
      return res.status(403).json({ success: false, message: "La cédula ingresada no coincide con la cuenta registrada." });
    }

    const correoActual = normCorreo(user.correo);
    if (!correoActual) {
      await db.run("UPDATE usuarios SET correo = ? WHERE id = ?", [correoInput, user.id]);
      user.correo = correoInput;
    } else if (correoActual !== correoInput) {
      return res.status(403).json({ success: false, message: "El correo no coincide con el ya vinculado a esta cuenta." });
    }

    const code = String(crypto.randomInt(100000, 999999));
    const key = String(user.id || user.telefono);
    walletBackupOtps.set(key, { code, expiresAt: Date.now() + 20 * 60 * 1000, attempts: 0 });

    const texto = "Código de 6 dígitos para respaldar tu frase de 12 palabras: " + code + " (vence en 20 min). Paso siguiente: ingrésalo en el panel y pulsa 'Verificar y revelar .txt'.";
    if (typeof enviarMensajeWhatsappSeguro === "function" && user.telefono) {
      await Promise.resolve(enviarMensajeWhatsappSeguro(user.telefono, texto)).catch(() => {});
    }

    return res.json({
      success: true,
      message: "Código de 6 dígitos enviado a tu WhatsApp (" + (user.telefono || "registrado") + "). Paso 2: escríbelo abajo y pulsa 'Verificar y revelar .txt'.",
      assignedWallet: user.assigned_wallet || "",
      respaldoCompletado: Boolean(user.respaldo_completado),
      correo: user.correo
    });
  } catch (e) {
    console.error("Error en /api/wallet-backup/request-code:", e);
    return res.status(500).json({ success: false, message: "Error al solicitar el código." });
  }
});

app.post("/api/wallet-backup/verify-code", async (req, res) => {
  try {
    const codeInput = String((req.body && req.body.code) || "").trim();
    const cedulaInput = normCedula(req.body && req.body.cedula);
    const correoInput = normCorreo(req.body && req.body.correo);
    const telefonoSession = String((req.body && req.body.telefono) || (req.session && req.session.telefono) || "").trim();

    if (!/^[0-9]{6}$/.test(codeInput)) {
      return res.status(400).json({ success: false, message: "Ingresa un código válido de 6 dígitos." });
    }

    const sql = telefonoSession
      ? "SELECT id, telefono, cedula, correo, assigned_wallet, respaldo_completado FROM usuarios WHERE telefono = ? LIMIT 1"
      : "SELECT id, telefono, cedula, correo, assigned_wallet, respaldo_completado FROM usuarios WHERE UPPER(REPLACE(REPLACE(TRIM(cedula), '-', ''), ' ', '')) = ? AND LOWER(TRIM(correo)) = ? LIMIT 1";
    const params = telefonoSession ? [telefonoSession] : [cedulaInput, correoInput];

    const user = await db.get(sql, params);
    if (!user) {
      return res.status(404).json({ success: false, message: "Cuenta no encontrada." });
    }

    const key = String(user.id || user.telefono);
    const entry = walletBackupOtps.get(key);
    if (!entry || Date.now() > entry.expiresAt) {
      walletBackupOtps.delete(key);
      return res.status(400).json({ success: false, message: "Código vencido o no solicitado. Pide uno nuevo." });
    }
    if (entry.attempts >= 5) {
      walletBackupOtps.delete(key);
      return res.status(429).json({ success: false, message: "Demasiados intentos. Solicita otro código." });
    }
    if (entry.code !== codeInput) {
      entry.attempts += 1;
      return res.status(400).json({ success: false, message: "Código incorrecto. Revisa tu WhatsApp." });
    }

    walletBackupOtps.delete(key);
    await db.run(
      "UPDATE usuarios SET respaldo_completado = 1, respaldo_fecha = datetime('now') WHERE id = ?",
      [user.id]
    );


    return res.json({
      success: true,
      assignedWallet: user.assigned_wallet || "",
      respaldoCompletado: true
    });
  } catch (e) {
    console.error("Error en /api/wallet-backup/verify-code:", e);
    return res.status(500).json({ success: false, message: "Error al validar el código." });
  }
});

// === RECUPERACION DE PIN (WHATSAPP + REFERENCIA DE CUENTA) ===
app.post('/api/recuperar-pin-request', limiterPagos, async (req, res) => {
  try {
    const telRaw = String(req.body?.telefono || req.body?.telefonoUsuario || '').trim();
    const telLimpio = telRaw.replace(/\D/g, '');
    if (!telLimpio) {
      return res.status(400).json({ success: false, message: 'El teléfono es obligatorio.' });
    }
    const usuario = await db.get(
      'SELECT id, telefono, cedula, correo FROM usuarios WHERE telefono = ? OR telefono = ?',
      [telRaw, telLimpio]
    );
    if (!usuario) {
      return res.status(404).json({ success: false, message: 'Número no registrado.' });
    }
    const otp = String(Math.floor(100000 + Math.random() * 900000));
    const clave = usuario.telefono || telLimpio;
    codigosRecuperacion.set(clave, { otp, timestamp: Date.now() });
    const msg = `🔐 Recuperación de PIN\nTu código OTP de 6 dígitos es: ${otp}\nVálido por 20 minutos.`;
    if (typeof enviarMensajeWhatsappSeguro === 'function') {
      await Promise.resolve(enviarMensajeWhatsappSeguro(clave, msg)).catch(() => {});
    }
    return res.json({ success: true, message: 'Código OTP enviado por WhatsApp.' });
  } catch (err) {
    console.error('Error en /api/recuperar-pin-request:', err);
    return res.status(500).json({ success: false, message: 'Error al solicitar el código.' });
  }
});

app.post('/api/recuperar-pin-confirm', limiterPagos, async (req, res) => {
  try {
    const telRaw = String(req.body?.telefono || '').trim();
    const telLimpio = telRaw.replace(/\D/g, '');
    const otp = String(req.body?.otp || req.body?.codigo || '').trim();
    const ultimos4 = String(req.body?.ultimos4Cedula || '').replace(/\D/g, '').trim();
    const correoInput = String(req.body?.correo || '').trim().toLowerCase();
    const nuevoPin = String(req.body?.nuevoPin || req.body?.pinNuevo || '').trim();
    if (!telLimpio || !otp || !/^\d{4}$/.test(nuevoPin)) {
      return res.status(400).json({ success: false, message: 'Datos incompletos o PIN inválido (4 dígitos).' });
    }
    const usuario = await db.get(
      'SELECT id, telefono, cedula, correo FROM usuarios WHERE telefono = ? OR telefono = ?',
      [telRaw, telLimpio]
    );
    if (!usuario) {
      return res.status(404).json({ success: false, message: 'Usuario no encontrado.' });
    }
    const clave = usuario.telefono || telLimpio;
    const reg = codigosRecuperacion.get(clave) || codigosRecuperacion.get(telLimpio);
    const vigente = reg && reg.otp === otp && (Date.now() - reg.timestamp <= 20 * 60 * 1000);
    if (!vigente) {
      return res.status(400).json({ success: false, message: 'Código OTP inválido o expirado.' });
    }
    const cedulaDb = String(usuario.cedula || '').replace(/\D/g, '');
    const correoDb = String(usuario.correo || '').trim().toLowerCase();
    if (ultimos4 && cedulaDb.slice(-4) !== ultimos4) {
      return res.status(403).json({ success: false, message: 'Los últimos 4 dígitos de la cédula no coinciden.' });
    }
    if (correoInput && correoDb && correoDb !== correoInput) {
      return res.status(403).json({ success: false, message: 'El correo no coincide con la cuenta.' });
    }
    await db.run('UPDATE usuarios SET pinSeguridad = ? WHERE id = ?', [nuevoPin, usuario.id]);
    codigosRecuperacion.delete(clave);
    codigosRecuperacion.delete(telLimpio);
    if (typeof enviarMensajeWhatsappSeguro === 'function') {
      await Promise.resolve(
        enviarMensajeWhatsappSeguro(clave, '✅ Tu PIN de seguridad fue actualizado con éxito.')
      ).catch(() => {});
    }
    return res.json({ success: true, message: 'PIN actualizado con éxito.' });
  } catch (err) {
    console.error('Error en /api/recuperar-pin-confirm:', err);
    return res.status(500).json({ success: false, message: 'Error al confirmar recuperación de PIN.' });
  }
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Servidor de PagoMóvil USDT corriendo en el puerto ${PORT}`);
});