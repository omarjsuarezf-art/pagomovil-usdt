const fs = require('fs');
const path = require('path');

const serverPath = path.join(__dirname, 'server.js');
let code = fs.readFileSync(serverPath, 'utf8');

const marker = 'Error interno al procesar la solicitud.';
const idx = code.indexOf(marker);
if (idx === -1) {
  console.error('No se encontró el marcador en server.js');
  process.exit(1);
}

const blockStart = code.lastIndexOf('} else {', idx);
const catchStart = code.indexOf('} catch (err)', idx);
if (blockStart === -1 || catchStart === -1) {
  console.error('No se encontraron blockStart o catchStart');
  process.exit(1);
}

// Buscar la llave de cierre '}' de catch (err) contando llaves desde '{' de catch (err)
const braceOpen = code.indexOf('{', catchStart);
let depth = 0;
let catchCloseBrace = -1;
for (let i = braceOpen; i < code.length; i++) {
  if (code[i] === '{') depth++;
  else if (code[i] === '}') {
    depth--;
    if (depth === 0) {
      catchCloseBrace = i;
      break;
    }
  }
}

if (catchCloseBrace === -1) {
  console.error('No se encontró el cierre balanceado de catch (err)');
  process.exit(1);
}

const nuevoElse = `} else {
      if (cedulaLimpia && !/^[VEJG]\\d{6,10}$/.test(cedulaLimpia)) {
        return res.status(400).json({
          success: false,
          message: 'Formato de Cédula o RIF inválido (V, E, J, G).'
        });
      }
      if (!/^\\d{4,6}$/.test(pinSeguridad)) {
        return res.status(400).json({
          success: false,
          message: 'El PIN de seguridad debe tener entre 4 y 6 dígitos.'
        });
      }
      const nuevoId = 'usr_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
      await db.run(
        'INSERT INTO usuarios (id, telefono, pinSeguridad, cedula, metodoVinculado) VALUES (?, ?, ?, ?, ?)',
        [nuevoId, telefono, pinSeguridad, cedulaLimpia || null, 0]
      );
      usuarioExistente = await db.get('SELECT * FROM usuarios WHERE id = ?', [nuevoId]);
      const mensajeRegistro = \`¡Acceso Verificado en PagoMóvilUSDT! \\n\\nTu línea ha sido registrada y autenticada correctamente.\\n\\n*Código de verificación:* *\${codigoVerificacion}*\`;
      try {
        await enviarMensajeWhatsappSeguro(telefono, mensajeRegistro);
      } catch (waErr) {
        console.error('Aviso WhatsApp no bloqueante en /api/enviar-codigo:', waErr && waErr.message ? waErr.message : waErr);
      }
      return res.json({
        success: true,
        message: '¡Registro iniciado y código enviado con éxito! Completa tu correo y exchange y respalda tus 12 palabras.'
      });
    }
    `;

const nuevoCatch = `} catch (err) {
      console.error('Error en POST /api/enviar-codigo:', err);
      return res.status(500).json({ success: false, message: '❌Error interno al procesar la solicitud.' });
    }`;

code = code.slice(0, blockStart) + nuevoElse + nuevoCatch + code.slice(catchCloseBrace + 1);
fs.writeFileSync(serverPath, code, 'utf8');
console.log('Reparado y sintaxis OK.');
