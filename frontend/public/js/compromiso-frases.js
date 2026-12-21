(function () {
  "use strict";

  const KEY_ACEPTADO = "acepto_compromiso_frases_12";
  const KEY_FECHA = "fecha_compromiso_frases_12";
  const MODAL_ID = "modalCompromisoFrases12";
  const STYLE_ID = "estiloCompromisoFrases12";

  function obtenerIdentidadUsuario() {
    let telefono = "";
    let cedula = "";
    try {
      const inpTel = document.getElementById("telefono");
      const inpCed = document.getElementById("respaldoCedulaInput");
      telefono = (
        (inpTel && inpTel.value ? inpTel.value : "") ||
        localStorage.getItem("telefonoUsuario") ||
        localStorage.getItem("userPhone") ||
        ""
      ).trim();
      cedula = (
        (inpCed && inpCed.value ? inpCed.value : "") ||
        localStorage.getItem("cedulaUsuario") ||
        sessionStorage.getItem("cedulaUsuario") ||
        ""
      ).trim();
    } catch (e) {}
    return { telefono, cedula };
  }

  function claveUsuario(base, telefono) {
    return telefono ? `${base}_${telefono}` : base;
  }

  function yaAceptoCompromiso() {
    const { telefono } = obtenerIdentidadUsuario();
    try {
      return (
        localStorage.getItem(claveUsuario(KEY_ACEPTADO, telefono)) === "1" ||
        localStorage.getItem(KEY_ACEPTADO) === "1"
      );
    } catch (e) {
      return false;
    }
  }

  function volvioTrasVincularEnPanel() {
  try {
    const ruta = window.location ? String(window.location.pathname || "") : "";
    const enPanel = ruta.includes("/panel") || ruta.includes("pagoMovilUI");
    if (!enPanel) return false;
    const { telefono } = obtenerIdentidadUsuario();
    if (!telefono) return false;
    const keyTel = `pendienteConformidadVinculo_${String(telefono).trim()}`;
    return localStorage.getItem(keyTel) === "1";
  } catch (e) {
    return false;
  }
})();
