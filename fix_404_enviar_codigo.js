const fs = require('fs');
const path = require('path');

const serverPath = path.join(__dirname, 'server.js');
let code = fs.readFileSync(serverPath, 'utf8');

const marker = 'Debe registrarse primero.';
const idx = code.indexOf(marker);
if (idx === -1) {
  console.error('No se encontró el texto objetivo en server.js');
  process.exit(1);
}

const blockStart = code.lastIndexOf('} else {', idx);
const blockEnd = code.indexOf('} catch (err)', idx);
if (blockStart === -1 || blockEnd === -1) {
  console.error('No se pudieron delimitar los límites del bloque else');
  process.exit(1);
}

const nuevoBloque = `} else {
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
      await enviarMensajeWhatsappSeguro(telefono, mensajeRegistro);
      return res.json({
        success: true,
        message: '¡Registro iniciado y código enviado con éxito! Completa tu correo y exchange y respalda tus 12 palabras.'
      });
    }
    `;

code = code.slice(0, blockStart) + nuevoBloque + code.slice(blockEnd);
fs.writeFileSync(serverPath, code, 'utf8');
console.log('Bloque 404 reemplazado con éxito.');
