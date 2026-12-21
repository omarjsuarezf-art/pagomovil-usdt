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
      const textoBody = document.body ? String(document.body.innerText || "") : "";
      const vinculoListo =
        localStorage.getItem("vinculoCompletadoGlobal") === "1" ||
        localStorage.getItem("pagomovil_vinculacion_completada") === "1" ||
        localStorage.getItem("pagomovil_volver_panel_compromiso") === "1" ||
        localStorage.getItem("pendienteConformidadVinculo") === "1" ||
        textoBody.includes("Usuario verificado") ||
        textoBody.includes("Respaldado");
      return Boolean(vinculoListo);
    } catch (e) {
      return false;
    }
  }

  function marcarAceptadoLocal(fechaIso) {
    const { telefono } = obtenerIdentidadUsuario();
    try {
      localStorage.setItem(KEY_ACEPTADO, "1");
      localStorage.setItem(KEY_FECHA, fechaIso);
      localStorage.removeItem("pagomovil_volver_panel_compromiso");
      if (telefono) {
        localStorage.setItem(claveUsuario(KEY_ACEPTADO, telefono), "1");
        localStorage.setItem(claveUsuario(KEY_FECHA, telefono), fechaIso);
      }
    } catch (e) {}
  }

  async function registrarEnServidor(fechaIso) {
    const { telefono, cedula } = obtenerIdentidadUsuario();
    try {
      const resp = await fetch("/api/wallet-backup/aceptar-compromiso", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          telefono,
          cedula,
          fecha: fechaIso,
          obligacion: "total_obligacion_usuario_guardar_y_cuidar_frases_y_cartera",
          responsabilidadPlataforma: "sin_responsabilidad_por_perdida_o_extravio"
        })
      });
      return resp.ok;
    } catch (e) {
      return false;
    }
  }

  function asegurarEstilos() {
    if (!document.head || document.getElementById(STYLE_ID)) return;
    const st = document.createElement("style");
    st.id = STYLE_ID;
    st.textContent =
      "#modalCompromisoFrases12{position:fixed;inset:0;z-index:10000;background:rgba(2,6,23,0.78);display:flex;align-items:center;justify-content:center;padding:12px;}" +
      "#modalCompromisoFrases12 .cf-card{width:100%;max-width:420px;max-height:85vh;overflow-y:auto;background:#0f172a;border:1px solid #334155;border-radius:14px;padding:18px;color:#f8fafc;box-shadow:0 20px 50px rgba(0,0,0,0.6);box-sizing:border-box;}" +
      "#modalCompromisoFrases12 .cf-title{font-size:15px;font-weight:700;color:#38bdf8;margin-bottom:8px;}" +
      "#modalCompromisoFrases12 .cf-q{font-size:13px;line-height:1.4;color:#e2e8f0;margin:0 0 8px 0;}" +
      "#modalCompromisoFrases12 .cf-body{font-size:12px;line-height:1.4;color:#cbd5e1;margin:0 0 14px 0;}" +
      "#modalCompromisoFrases12 .cf-actions{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;}" +
      "@media (max-width: 480px){" +
      "#modalCompromisoFrases12{padding:10px;}" +
      "#modalCompromisoFrases12 .cf-card{max-width:100%;max-height:88vh;padding:14px;border-radius:12px;}" +
      "#modalCompromisoFrases12 .cf-title{font-size:14px;}" +
      "#modalCompromisoFrases12 .cf-q{font-size:12px;}" +
      "#modalCompromisoFrases12 .cf-body{font-size:11px;margin-bottom:12px;}" +
      "#modalCompromisoFrases12 .cf-actions{flex-direction:column-reverse;}" +
      "#modalCompromisoFrases12 .cf-actions button{width:100%;}" +
      "}";
    document.head.appendChild(st);
  }

  function cerrarModal() {
    const el = document.getElementById(MODAL_ID);
    if (el) el.remove();
  }

  function abrirVentanaCompromiso() {
    if (!document.body || document.getElementById(MODAL_ID)) return;
    if (yaAceptoCompromiso() || !volvioTrasVincularEnPanel()) return;
    asegurarEstilos();

    const overlay = document.createElement("div");
    overlay.id = MODAL_ID;

    const card = document.createElement("div");
    card.className = "cf-card";
    card.innerHTML =
      '<div class="cf-title">Confirmación de Respaldo y Responsabilidad</div>' +
      '<p class="cf-q"><strong>¿Ya obtuviste y guardaste tu descarga / frases de respaldo?</strong></p>' +
      '<p class="cf-body">Última confirmación tras vincular: aceptas que es de tu total y exclusiva obligación guardar y cuidar tanto tus frases como tu cartera. La plataforma no custodia ni asume ninguna responsabilidad por pérdida, extravío, robo o mal uso.</p>' +
      '<div class="cf-actions">' +
      '<button type="button" id="btnCancelarCompromisoModal" style="padding:8px 12px;border-radius:8px;border:1px solid #475569;background:#1e293b;color:#e2e8f0;font-size:12px;font-weight:600;cursor:pointer;">Aún no / Revisar</button>' +
      '<button type="button" id="btnAceptarCompromisoModal" style="padding:8px 12px;border-radius:8px;border:1px solid #10b981;background:#059669;color:#ffffff;font-size:12px;font-weight:700;cursor:pointer;">Sí, ya descargué y acepto</button>' +
      '</div>';

    overlay.appendChild(card);
    document.body.appendChild(overlay);

    document.getElementById("btnCancelarCompromisoModal").addEventListener("click", function () {
      cerrarModal();
    });

    document.getElementById("btnAceptarCompromisoModal").addEventListener("click", async function () {
      const btnOk = document.getElementById("btnAceptarCompromisoModal");
      if (btnOk) btnOk.disabled = true;
      const fechaIso = new Date().toISOString();
      marcarAceptadoLocal(fechaIso);
      try {
        localStorage.setItem("pagomovil_usuario_verificado", "1");
        localStorage.setItem("pagomovil_vinculacion_completada", "1");
        localStorage.setItem("pm_12pal_verificado_v1", "1");
      } catch (e) {}
      await registrarEnServidor(fechaIso);
      cerrarModal();
      if (typeof window.sincronizarEstadoUsuarioVerificado === "function") {
        window.sincronizarEstadoUsuarioVerificado(true);
      }
      if (typeof congelarRespaldoCompletado === "function") {
        congelarRespaldoCompletado();
      }
      if (typeof window.ocultarPanel12Respaldo === "function") {
        window.ocultarPanel12Respaldo();
      }
      window.alert(
        "Confirmación registrada: aceptaste que tanto tus frases como tu cartera son de tu exclusiva responsabilidad y no de la plataforma."
      );
    });
  }

  function evaluarMomentoCompromiso() {
    if (yaAceptoCompromiso() || !volvioTrasVincularEnPanel()) {
      cerrarModal();
      return;
    }
    abrirVentanaCompromiso();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", evaluarMomentoCompromiso);
  } else {
    evaluarMomentoCompromiso();
  }
  window.addEventListener("storage", evaluarMomentoCompromiso);
  setInterval(evaluarMomentoCompromiso, 1500);
})();
