const fs = require('fs');
const path = require('path');

const htmlPath = path.join(__dirname, 'frontend', 'public', 'authMovilUI.html');
let html = fs.readFileSync(htmlPath, 'utf8');

html = html.replace(
  'Compatible exclusivamente con exchanges y redes de USDT, garantizando transferencias directas y seguras.',
  'Completa solo tu correo y exchange. Una vez respaldado con tus 12 palabras, introduce la palabra que te pide el sistema o vuelve al panel principal para quedar operativo.'
);

html = html.replace(
  'Ingresa tu frase aleatoria o de 12 palabras',
  'Ingresa la palabra solicitada o tu frase/respaldo de 12 palabras'
);

fs.writeFileSync(htmlPath, html, 'utf8');
console.log('Textos del flujo actualizados en authMovilUI.html');
