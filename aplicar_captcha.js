const fs = require('fs');
const path = require('path');

const serverPath = path.join(__dirname, 'server.js');
const htmlPath = path.join(__dirname, 'frontend', 'public', 'authMovilUI.html');

let serverCode = fs.readFileSync(serverPath, 'utf8');
let htmlCode = fs.readFileSync(htmlPath, 'utf8');

// 1. Agregar gestor de retos y endpoint GET /api/captcha-reto en server.js
if (!serverCode.includes('/api/captcha-reto')) {
  const captchaBackend = `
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
    if (ahora - item.creadoEn > 5 * 60 * 1000) {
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
  const item = retosCaptcha.get(String(retoId).trim());
  if (!item) return false;
  retosCaptcha.delete(String(retoId).trim());
  return item.codigo === String(codigoHumano).trim().toUpperCase();
}
`;

  const anclaRuta = "app.post('/api/enviar-codigo'";
  const idxRuta = serverCode.indexOf(anclaRuta);
  if (idxRuta === -1) {
    throw new Error('No se encontró app.post(\'/api/enviar-codigo\' en server.js');
  }
  serverCode = serverCode.slice(0, idxRuta) + captchaBackend + '\n' + serverCode.slice(idxRuta);

  // Validar reto antes de consultar o enviar WhatsApp en POST /api/enviar-codigo
  const anclaValidacion = "const cedulaLimpia = cedulaRaw.replace(/-/g, '');";
  const idxVal = serverCode.indexOf(anclaValidacion);
  if (idxVal === -1) {
    throw new Error('No se encontró cedulaLimpia dentro de /api/enviar-codigo');
  }

  const bloqueValidacion = `
  const retoId = req.body.retoId || '';
  const codigoHumano = req.body.codigoHumano || '';
  const esEnvioNormal = Boolean(req.body.esEnvioNormal);
  if (!esEnvioNormal && !consumirYValidarReto(retoId, codigoHumano)) {
    return res.status(400).json({
      success: false,
      message: 'Prueba humana inválida o vencida. Escribe el código de letras y números mostrado.'
    });
  }
`;
  const finLinea = serverCode.indexOf('\n', idxVal);
  serverCode = serverCode.slice(0, finLinea + 1) + bloqueValidacion + serverCode.slice(finLinea + 1);
}

// 2. Agregar bloque visual de prueba humana debajo del PIN en authMovilUI.html
if (!htmlCode.includes('id="codigoHumano"')) {
  const anclaBoton = '<button type="button" onclick="enviarCodigoWhatsApp()"';
  const idxBtn = htmlCode.indexOf(anclaBoton);
  if (idxBtn === -1) {
    throw new Error('No se encontró el botón enviarCodigoWhatsApp() en authMovilUI.html');
  }

  const bloqueHtml = `
          <div id="bloquePruebaHumana" class="mt-3 p-3 rounded-xl bg-slate-900/90 border border-slate-700 space-y-2">
            <div class="flex items-center justify-between">
              <span class="text-xs font-medium text-slate-300">Prueba humana (letras y números)</span>
              <button type="button" onclick="cargarRetoCaptcha()" class="text-[11px] text-sky-400 hover:underline cursor-pointer">
                Cambiar código
              </button>
            </div>
            <div class="flex items-center gap-2">
              <div id="textoRetoCaptcha" class="px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-sm font-bold tracking-widest text-amber-300 select-none">
                -----
              </div>
              <input type="text" id="codigoHumano" maxlength="6" autocomplete="off" placeholder="Escribe el código" class="flex-1 px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg focus:ring-2 focus:ring-sky-500 focus:outline-none text-sm text-white uppercase font-mono">
            </div>
          </div>
          <div class="mt-3">
`;
  htmlCode = htmlCode.slice(0, idxBtn) + bloqueHtml + htmlCode.slice(idxBtn);

  // Enviar retoId y codigoHumano en enviarCodigoWhatsApp
  const anclaFetchBody = 'body: JSON.stringify({ cedulaTitular, telefono, pinSeguridad })';
  if (htmlCode.includes(anclaFetchBody)) {
    htmlCode = htmlCode.replace(
      anclaFetchBody,
      "body: JSON.stringify({ cedulaTitular, telefono, pinSeguridad, retoId: retoCaptchaActual, codigoHumano: (document.getElementById('codigoHumano')?.value || '').trim() })"
    );
  }

  // Cargar reto automáticamente y refrescar si falla
  const helperJs = `
let retoCaptchaActual = '';
async function cargarRetoCaptcha() {
  try {
    const r = await fetch('/api/captcha-reto');
    const d = await r.json();
    if (d && d.success) {
      retoCaptchaActual = d.retoId;
      const box = document.getElementById('textoRetoCaptcha');
      const inp = document.getElementById('codigoHumano');
      if (box) box.textContent = d.codigo;
      if (inp) inp.value = '';
    }
  } catch (e) {
    console.error('Error cargando prueba humana:', e);
  }
}
document.addEventListener('DOMContentLoaded', () => {
  cargarRetoCaptcha();
});
`;
  const idxScriptEnd = htmlCode.lastIndexOf('</script>');
  if (idxScriptEnd !== -1) {
    htmlCode = htmlCode.slice(0, idxScriptEnd) + helperJs + '\n' + htmlCode.slice(idxScriptEnd);
  }
}

fs.writeFileSync(serverPath, serverCode, 'utf8');
fs.writeFileSync(htmlPath, htmlCode, 'utf8');
console.log('Listo: server.js y authMovilUI.html actualizados.');
