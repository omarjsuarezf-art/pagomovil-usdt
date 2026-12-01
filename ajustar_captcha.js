const fs = require('fs');
const path = require('path');

const serverPath = path.join(__dirname, 'server.js');
let code = fs.readFileSync(serverPath, 'utf8');

// Subir expiración de 5 min a 20 min
code = code.replace(/5 \* 60 \* 1000/g, '20 * 60 * 1000');

// Consumir el reto solo si el código coincide (para no quemarlo por un error de tipeo)
code = code.replace(
  /retosCaptcha\.delete\(String\(retoId\)\.trim\(\)\);\s*return item\.codigo === String\(codigoHumano\)\.trim\(\)\.toUpperCase\(\);/g,
  `const ok = item.codigo === String(codigoHumano).trim().toUpperCase();
  if (ok) retosCaptcha.delete(String(retoId).trim());
  return ok;`
);

fs.writeFileSync(serverPath, code, 'utf8');
console.log('Ajuste aplicado en server.js.');
