const fs = require('fs');
const path = require('path');

const serverPath = path.join(__dirname, 'server.js');
let code = fs.readFileSync(serverPath, 'utf8');

// 1. Quitar el bloqueo 403 por metodoVinculado !== 1 dentro de POST /api/enviar-codigo
code = code.replace(
  /if \(!esComercio && usuarioExistente\.metodoVinculado !== 1\) \{\s*return res\.status\(403\)\.json\(\{\s*success: false,\s*bloqueoRegistro: true,[\s\S]*?\}\);\s*\}/m,
  `// Flujo directo: permitir avanzar para completar método, respaldo de 12 palabras y palabra solicitada`
);

// 2. Si no existe el usuario aún en /api/enviar-codigo, registrar al vuelo con teléfono, PIN y cédula para que el mismo botón abra paso
code = code.replace(
  /\} else \{\s*return res\.status\(404\)\.json\(\{\s*success: false,\s*message: '❌El número no está registrado\. Debe registrarse primero\.'\s*\}\);\s*\}/m,
  `} else {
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
    }`
);

fs.writeFileSync(serverPath, code, 'utf8');
console.log('Flujo directo aplicado en server.js.');
