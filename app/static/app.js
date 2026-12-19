// Archivo app/static/app.js: lógica del navegador que conecta index.html con la API de FastAPI (app/main.py).
// Refresca los datos cada 5 segundos sin recargar la página y construye todo usando textContent para evitar XSS.
"use strict";

(() => {
  // Constantes y estado temporal en memoria del navegador.
  const CLAVE_STORAGE = "agente_tutor_token";
  const LETRAS = "ABCDEFGH";
  const INTERVALO_REFRESCO_MS = 5000;
  const TITULO_SOLO_LECTURA =
    "Modo lectura: solo la dueña puede guardar cambios. Introduce la clave para habilitar esta acción.";

  let tokenEnMemoria = "";
  let accesoAbiertoVerificado = false;
  let idIntervaloRefresco = null;
  let mazosCache = [];
  let temasCache = [];
  let coleccionesCache = [];
  let confirmandoBorradoId = null;
  let editandoTemaId = null;
  let accionPendiente = null;
  let temporizadorAviso = null;
  let recargaEnCurso = false;
  const leidasLocalmente = new Set();

  // Formateador de fechas y horas en español para mostrar cuándo ocurrió cada evento.
  const formatoFechaHora = new Intl.DateTimeFormat("es", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  // Atajo para buscar un elemento del HTML por su atributo id.
  function el(id) {
    return document.getElementById(id);
  }

  // Crea un nodo HTML limpio y coloca su texto con textContent para evitar XSS.
  function crear(etiqueta, clase, texto) {
    const nodo = document.createElement(etiqueta);
    if (clase) nodo.className = clase;
    if (texto !== undefined && texto !== null) nodo.textContent = String(texto);
    return nodo;
  }

  // Devuelve el conteo con concordancia singular/plural en español.
  function pluralizar(n, singular, plural) {
    return `${n} ${Number(n) === 1 ? singular : plural}`;
  }

  // Corrige formas tipo "3 tema(s)", "1 ficha(s) guardada(s)" o "los 1 tema" que llegan del backend.
  function normalizarPluralesTexto(texto) {
    if (texto === undefined || texto === null) return "";
    let salida = String(texto);
    salida = salida.replace(
      /(\d+)\s+([A-Za-zÁÉÍÓÚáéíóúÜüÑñ]+)\((s|es)\)(?:\s+([A-Za-zÁÉÍÓÚáéíóúÜüÑñ]+)\((s|es)\))?/g,
      (_, num, p1, suf1, p2, suf2) => {
        const esUno = Number(num) === 1;
        const w1 = esUno ? p1 : `${p1}${suf1}`;
        if (p2) {
          const w2 = esUno ? p2 : `${p2}${suf2}`;
          return `${num} ${w1} ${w2}`;
        }
        return `${num} ${w1}`;
      }
    );
    salida = salida.replace(/\(([0-9]+)\s+([A-Za-zÁÉÍÓÚáéíóúÜüÑñ]+)\((s|es)\)\)/g, (_, num, p1, suf1) => {
      return `(${num} ${Number(num) === 1 ? p1 : `${p1}${suf1}`})`;
    });
    salida = salida.replace(/([A-Za-zÁÉÍÓÚáéíóúÜüÑñ]+)\((s|es)\)/g, (_, p1, suf1) => `${p1}${suf1}`);
    salida = salida.replace(/\blos 1 tema\b/gi, (m) => (m[0] === "L" ? "El tema" : "el tema"));
    salida = salida.replace(/\b1 respuestas\b/gi, "1 respuesta");
    salida = salida.replace(/\b1 temas\b/gi, "1 tema");
    salida = salida.replace(/\b1 preguntas\b/gi, "1 pregunta");
    salida = salida.replace(/\b1 fallos\b/gi, "1 fallo");
    salida = salida.replace(/\b1 aciertos\b/gi, "1 acierto");
    return salida;
  }

  // Rellena un nodo convirtiendo fragmentos entre backticks en <code> sin usar HTML crudo.
  function poblarTextoFormateado(nodo, texto) {
    const limpio = normalizarPluralesTexto(texto);
    nodo.replaceChildren();
    if (!limpio) return;
    const regex = /`([^`\n]+)`/g;
    let ultimo = 0;
    let coincidencia;
    while ((coincidencia = regex.exec(limpio)) !== null) {
      if (coincidencia.index > ultimo) {
        nodo.appendChild(document.createTextNode(limpio.slice(ultimo, coincidencia.index)));
      }
      nodo.appendChild(crear("code", "codigo-inline", coincidencia[1]));
      ultimo = regex.lastIndex;
    }
    if (ultimo < limpio.length) {
      nodo.appendChild(document.createTextNode(limpio.slice(ultimo)));
    }
  }

  // Crea un elemento y renderiza su texto con backticks inline y plurales corregidos.
  function crearFormateado(etiqueta, clase, texto) {
    const nodo = crear(etiqueta, clase);
    poblarTextoFormateado(nodo, texto);
    return nodo;
  }

  // Quita backticks simples en textos planos (como títulos o etiquetas cortas) y normaliza plurales.
  function limpiarTextoPlano(texto) {
    return normalizarPluralesTexto(texto).replace(/`([^`\n]+)`/g, "$1");
  }

  // Clasifica los temas dando prioridad al origen DevCards aunque el backend envíe tipo "nota".
  function tipoEfectivoTema(t) {
    if (t && t.origen === "devcards") return "devcard";
    return (t && t.tipo) || "nota";
  }

  // Comprueba si el usuario tiene el cursor o foco del teclado dentro de un bloque para no interrumpirlo al refrescar.
  function contieneFoco(contenedor) {
    const activo = document.activeElement;
    return Boolean(activo && contenedor && contenedor.contains(activo));
  }

  // ---- Token y almacenamiento seguro ----------------------------------------
  // Lee la clave de acceso (TUTOR_TOKEN) desde memoria o localStorage para enviarla en la cabecera X-Tutor-Token.
  function obtenerToken() {
    if (tokenEnMemoria) return tokenEnMemoria;
    try {
      tokenEnMemoria = window.localStorage.getItem(CLAVE_STORAGE) || "";
    } catch (_) {
      tokenEnMemoria = "";
    }
    return tokenEnMemoria;
  }

  // Guarda o borra la clave de acceso en localStorage (si el navegador lo bloquea, queda solo en memoria).
  function guardarToken(valor) {
    tokenEnMemoria = valor || "";
    try {
      if (tokenEnMemoria) {
        window.localStorage.setItem(CLAVE_STORAGE, tokenEnMemoria);
      } else {
        window.localStorage.removeItem(CLAVE_STORAGE);
      }
    } catch (_) {
      // Si localStorage está restringido, el token queda en memoria de esta sesión.
    }
  }

  // Determina si la interfaz debe comportarse en modo lectura (sin clave guardada ni acceso abierto confirmado).
  function esModoVisitante() {
    return !obtenerToken() && !accesoAbiertoVerificado;
  }

  // Aplica el estado visual y funcional de modo lectura al banner y a un botón concreto.
  function aplicarEstadoBotonEscritura(btn, soloLectura) {
    if (!btn) return;
    if (btn.dataset.tituloOriginal === undefined) {
      btn.dataset.tituloOriginal = btn.title || "";
    }
    if (soloLectura) {
      btn.disabled = true;
      btn.classList.add("btn-bloqueado-visitante");
      btn.title = TITULO_SOLO_LECTURA;
    } else {
      btn.classList.remove("btn-bloqueado-visitante");
      btn.title = btn.dataset.tituloOriginal || "";
      btn.disabled = btn.dataset.bloqueadoPermanente === "1";
    }
  }

  // Marca un botón dinámico como acción de escritura y sincroniza su estado con el modo visitante.
  function marcarSoloEscritura(btn) {
    if (!btn) return btn;
    btn.dataset.requiereClave = "1";
    aplicarEstadoBotonEscritura(btn, esModoVisitante());
    return btn;
  }

  // Muestra u oculta el aviso de modo lectura y bloquea o habilita los controles que escriben.
  function aplicarModoVisitante() {
    const soloLectura = esModoVisitante();
    const avisoVis = el("aviso-visitante");
    if (avisoVis) {
      avisoVis.hidden = !soloLectura;
    }
    for (const btn of document.querySelectorAll('[data-requiere-clave="1"]')) {
      aplicarEstadoBotonEscritura(btn, soloLectura);
    }
  }

  // ---- Formato de fechas y etiquetas ----------------------------------------
  // Convierte una cadena ISO en UTC enviada por FastAPI a un objeto Date válido.
  function parsearFecha(iso) {
    if (!iso) return null;
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // Convierte una fecha ISO en reloj local legible ("20/11, 21:45:10").
  function formatearFecha(iso) {
    const d = parsearFecha(iso);
    return d ? formatoFechaHora.format(d) : "—";
  }

  // Convierte una fecha ISO ("2026-12-19") en formato "DD/MM".
  function formatearDiaMes(fechaStr) {
    const texto = String(fechaStr || "");
    const partes = texto.slice(0, 10).split("-");
    if (partes.length === 3 && partes[1] && partes[2]) {
      return `${partes[2]}/${partes[1]}`;
    }
    return texto;
  }

  // Muestra cuánto falta o cuánto pasó desde una fecha ("en 45 s", "hace 2 min", "hace 3 días").
  function formatearRelativo(iso) {
    const d = parsearFecha(iso);
    if (!d) return "—";
    const diffS = Math.round((d.getTime() - Date.now()) / 1000);
    if (diffS <= 0) {
      const atras = Math.abs(diffS);
      if (atras < 60) return `hace ${atras} s`;
      if (atras < 3600) return `hace ${Math.round(atras / 60)} min`;
      if (atras <= 48 * 3600) return `hace ${Math.round(atras / 3600)} h`;
      return `hace ${pluralizar(Math.round(atras / 86400), "día", "días")}`;
    }
    if (diffS < 60) return `en ${diffS} s`;
    if (diffS < 3600) return `en ${Math.round(diffS / 60)} min`;
    if (diffS < 86400) return `en ${(diffS / 3600).toFixed(1)} h`;
    const dias = Number((diffS / 86400).toFixed(1));
    return `en ${dias} ${dias === 1 ? "día" : "días"}`;
  }

  // Elige el texto y color de la píldora según quién creó la pregunta (Gemini, DevCards o Motor local).
  function formatearFuente(fuente) {
    if (fuente === "gemini") return { texto: "Gemini", clase: "pildora pildora-azul" };
    if (fuente === "devcards") return { texto: "DevCards", clase: "pildora pildora-ok" };
    return { texto: "Motor local", clase: "pildora pildora-neutra" };
  }

  // Convierte el identificador de evaluador del backend en etiqueta legible.
  function formatearEvaluador(fuente) {
    if (fuente === "gemini") return "Gemini";
    if (fuente === "devcards") return "DevCards";
    if (fuente === "local") return "Motor local";
    return fuente || "Tutor";
  }

  // Devuelve el nombre visible con tildes correctas para cada tipo de entrada de la bitácora.
  function etiquetaTipoBitacora(tipo) {
    const mapa = {
      evaluacion: "Evaluación",
      decision: "Decisión",
      reflexion: "Reflexión",
      pregunta: "Pregunta",
      sistema: "Sistema",
      ciclo: "Ciclo",
      error: "Error",
    };
    return mapa[tipo] || tipo || "Registro";
  }

  // Asigna color visual a cada tipo de evento de la bitácora del agente.
  function claseTipoBitacora(tipo) {
    switch (tipo) {
      case "evaluacion":
        return "pildora pildora-ok";
      case "decision":
        return "pildora pildora-azul";
      case "pregunta":
        return "pildora pildora-aviso";
      case "reflexion":
        return "pildora pildora-aviso";
      case "error":
        return "pildora pildora-error";
      case "sistema":
        return "pildora pildora-azul";
      default:
        return "pildora pildora-neutra";
    }
  }

  // ---- Avisos en pantalla ---------------------------------------------------
  // Muestra un banner temporal arriba indicando si una operación salió bien o dio error.
  function mostrarAvisoGlobal(texto, esError = false) {
    const aviso = el("aviso-global");
    aviso.textContent = texto;
    aviso.classList.toggle("aviso-error", Boolean(esError));
    aviso.hidden = !texto;
    if (temporizadorAviso) clearTimeout(temporizadorAviso);
    if (texto) {
      temporizadorAviso = setTimeout(() => {
        aviso.hidden = true;
      }, 6500);
    }
  }

  // ---- Cliente HTTP ---------------------------------------------------------
  // Envía todas las peticiones fetch al backend añadiendo X-Tutor-Token; si recibe 401 pide la clave y reintenta.
  async function peticion(ruta, opciones = {}, reintento = null) {
    const headers = new Headers(opciones.headers || {});
    const token = obtenerToken();
    if (token) {
      headers.set("X-Tutor-Token", token);
    }
    if (opciones.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    const resp = await fetch(ruta, { ...opciones, headers });
    if (resp.status === 401) {
      abrirDialogoToken(
        "El servidor requiere la clave de acceso para guardar cambios.",
        reintento
      );
      const err = new Error("Clave de acceso requerida");
      err.status = 401;
      throw err;
    }

    if (!resp.ok) {
      let detalle = `Error HTTP ${resp.status}`;
      try {
        const datos = await resp.json();
        if (datos && datos.detail) {
          detalle = typeof datos.detail === "string" ? datos.detail : JSON.stringify(datos.detail);
        }
      } catch (_) {
        // Sin cuerpo JSON
      }
      const err = new Error(detalle);
      err.status = resp.status;
      throw err;
    }
    return resp.json();
  }

  // ---- Diálogo de clave de acceso -------------------------------------------
  // Abre la ventana modal para escribir TUTOR_TOKEN y guarda la acción que se reintentará al validar.
  function abrirDialogoToken(mensaje, reintento = null) {
    accionPendiente = typeof reintento === "function" ? reintento : null;
    const dlg = el("dialogo-token");
    const errorEl = el("error-token");
    errorEl.hidden = true;
    errorEl.textContent = "";
    el("desc-token").textContent =
      mensaje ||
      "Si el servidor tiene configurada la variable TUTOR_TOKEN, introduce la clave para agregar temas, responder o activar mazos.";
    el("input-token").value = obtenerToken();

    if (typeof dlg.showModal === "function") {
      if (!dlg.open) dlg.showModal();
    } else {
      dlg.setAttribute("open", "open");
    }
    el("input-token").focus();
  }

  // Cierra el diálogo modal de clave de acceso y limpia cualquier acción pendiente.
  function cerrarDialogoToken() {
    const dlg = el("dialogo-token");
    accionPendiente = null;
    if (typeof dlg.close === "function") {
      if (dlg.open) dlg.close();
    } else {
      dlg.removeAttribute("open");
    }
  }

  // Valida la clave escrita llamando a GET /api/acceso; si es correcta la guarda y ejecuta el reintento pendiente.
  async function manejarEnvioToken(evento) {
    evento.preventDefault();
    const input = el("input-token");
    const clave = input.value.trim();
    const errorEl = el("error-token");
    const btn = el("btn-guardar-token");

    errorEl.hidden = true;
    errorEl.textContent = "";
    btn.disabled = true;

    try {
      const headers = new Headers();
      if (clave) {
        headers.set("X-Tutor-Token", clave);
      }
      const resp = await fetch("/api/acceso", { headers });
      if (resp.status === 401) {
        errorEl.textContent = "Clave incorrecta. Verifica TUTOR_TOKEN e inténtalo de nuevo.";
        errorEl.hidden = false;
        input.focus();
        return;
      }
      if (!resp.ok) {
        errorEl.textContent = `No se pudo comprobar la clave (HTTP ${resp.status}).`;
        errorEl.hidden = false;
        return;
      }
      guardarToken(clave);
      accesoAbiertoVerificado = !clave;
      aplicarModoVisitante();
      const continuar = accionPendiente;
      cerrarDialogoToken();
      mostrarAvisoGlobal(clave ? "Clave verificada y guardada en este navegador." : "Acceso abierto verificado.");
      if (continuar) {
        await continuar();
      } else {
        await cargarTodo(true);
      }
    } catch (_) {
      errorEl.textContent = "Error de conexión al verificar la clave.";
      errorEl.hidden = false;
    } finally {
      btn.disabled = false;
    }
  }

  // ---- Renderizado: Cabecera y Estado ---------------------------------------
  // Actualiza la cabecera con los datos de GET /api/estado ("Desperté N veces...", ciclos, cerebro y BD).
  function renderizarEstado(estado) {
    const vivo = Boolean(estado.vivo);
    const pildoraVida = el("estado-vida");
    pildoraVida.textContent = vivo ? "Agente vivo" : "En pausa";
    pildoraVida.className = vivo ? "pildora pildora-ok" : "pildora pildora-aviso";

    const latido = estado.latido || {};
    const arranques = Number(latido.arranques || 0);
    const ciclos = Number(latido.ciclos || 0);

    el("frase-despertar").textContent =
      arranques === 1
        ? "Desperté 1 vez y recuerdo todo"
        : `Desperté ${arranques} veces y recuerdo todo`;

    el("stat-ciclos").textContent = String(ciclos);
    el("stat-ultimo-ciclo").textContent = latido.ultimo_ciclo
      ? `${formatearRelativo(latido.ultimo_ciclo)} (${formatearFecha(latido.ultimo_ciclo)})`
      : "Aún sin ciclos";
    el("stat-cerebro").textContent = estado.cerebro || "—";
    el("stat-bd").textContent = estado.base_de_datos || "—";

    const cfg = estado.configuracion || {};
    const intervalo = cfg.intervalo_ciclo_s !== undefined ? `${cfg.intervalo_ciclo_s}s` : "?";
    const escala = cfg.minutos_por_dia !== undefined ? `${cfg.minutos_por_dia} min/día` : "?";
    el("stat-ritmo").textContent = `cada ${intervalo} · ${escala}`;

    if (typeof estado.banco_devcards === "number") {
      el("pie-devcards").textContent = estado.banco_devcards.toLocaleString("es");
    }
  }

  // ---- Renderizado: Preguntas pendientes (preservando foco y texto) ----------
  // Mensaje guía cuando no hay ninguna pregunta esperando en el panel "Estudiar".
  function crearVacioPreguntas() {
    return crear(
      "p",
      "estado-vacio",
      "No hay preguntas pendientes ahora mismo. Agrega un tema en «Mis temas», activa un mazo de DevCards o pulsa «Ejecutar un ciclo ahora»."
    );
  }

  // Dibuja la tarjeta verde o ámbar con tu calificación (0-5), respuesta esperada y nueva fecha SM-2.
  function mostrarResultadoRespuesta(res) {
    const caja = el("resultado-respuesta");
    const esCorrecta = Boolean(res.correcta);
    caja.className = `resultado-respuesta ${esCorrecta ? "es-correcta" : "es-repasar"}`;
    caja.hidden = false;

    const cab = crear("div", "resultado-cabecera");
    const meta = crear("div", "resultado-meta");
    meta.appendChild(
      crear("span", `pildora ${esCorrecta ? "pildora-ok" : "pildora-aviso"}`, esCorrecta ? "Correcta" : "Por reforzar")
    );
    meta.appendChild(crear("span", "pildora pildora-neutra", `Nota: ${res.nota}/5`));
    meta.appendChild(crear("span", "pildora pildora-azul", `Evaluado por: ${formatearEvaluador(res.evaluado_por)}`));

    const btnCerrar = crear("button", "btn btn-terciario", "Ocultar");
    btnCerrar.type = "button";
    btnCerrar.addEventListener("click", () => {
      caja.hidden = true;
      caja.replaceChildren();
      // El botón enfocado desaparece: el foco pasa a la siguiente pregunta o al título de la sección.
      const siguiente = el("lista-preguntas").querySelector("button:not([disabled]), textarea:not([disabled])");
      enfocar(siguiente || el("titulo-estudiar"));
    });

    cab.append(meta, btnCerrar);

    const pTema = crear("p", "resultado-detalle");
    const strongTema = crear("strong", "", "Tema: ");
    pTema.append(strongTema, document.createTextNode(res.tema || ""));

    const pRetro = crearFormateado("p", "resultado-detalle", res.retroalimentacion || "");

    const pEsperada = crear("p", "resultado-detalle");
    const strongEsp = crear("strong", "", "Respuesta esperada: ");
    const spanEsp = crearFormateado("span", "", res.respuesta_esperada || "");
    pEsperada.append(strongEsp, spanEsp);

    const pSm2 = crear(
      "p",
      "resultado-sm2",
      `Próximo repaso SM-2: ${formatearRelativo(res.proximo_repaso)} (${formatearFecha(res.proximo_repaso)}) · Intervalo: ${pluralizar(res.intervalo_dias, "día", "días")} de estudio · Facilidad: ${Number(res.facilidad).toFixed(2)}`
    );

    caja.replaceChildren(cab, pTema, pRetro, pEsperada, pSm2);
    // La tarjeta respondida se retira de la lista; sin esto el foco del teclado caería en <body> (WCAG 2.4.3).
    caja.tabIndex = -1;
    enfocar(caja);
  }

  // Coloca el foco del teclado en un elemento accesible (necesario cuando cambia la tarjeta sin recargar).
  function enfocar(nodo) {
    if (!nodo) {
      return;
    }
    if (!nodo.hasAttribute("tabindex") && !/^(BUTTON|TEXTAREA|INPUT|A|SELECT)$/.test(nodo.tagName)) {
      nodo.tabIndex = -1;
    }
    nodo.focus({ preventScroll: false });
  }

  // Envía la letra elegida o el texto escrito a POST /api/preguntas/{id}/responder y muestra el resultado SM-2.
  async function enviarRespuesta(preguntaId, textoRespuesta, tarjetaNodo) {
    if (esModoVisitante()) return;
    if (tarjetaNodo) {
      tarjetaNodo.dataset.enviando = "1";
      for (const ctrl of tarjetaNodo.querySelectorAll("button, textarea")) {
        ctrl.disabled = true;
      }
    }

    try {
      const res = await peticion(
        `/api/preguntas/${preguntaId}/responder`,
        {
          method: "POST",
          body: JSON.stringify({ respuesta: textoRespuesta }),
        },
        () => enviarRespuesta(preguntaId, textoRespuesta, tarjetaNodo)
      );
      mostrarResultadoRespuesta(res);
      mostrarAvisoGlobal(`Respuesta evaluada para «${res.tema}» (nota ${res.nota}/5).`);
      if (tarjetaNodo && tarjetaNodo.parentNode) {
        tarjetaNodo.remove();
      }
      await cargarTodo(true);
    } catch (err) {
      if (err.status !== 401) {
        mostrarAvisoGlobal(err.message || "No se pudo enviar la respuesta.", true);
      }
      if (tarjetaNodo) {
        delete tarjetaNodo.dataset.enviando;
        for (const ctrl of tarjetaNodo.querySelectorAll("button, textarea")) {
          ctrl.disabled = false;
        }
      }
    }
  }

  // Decide si una tarjeta pendiente debe mostrar primero la ficha de lectura antes de la pregunta.
  function esModoLectura(p) {
    return Boolean(p && p.requiere_lectura && p.lectura && !leidasLocalmente.has(String(p.id)));
  }

  // Llama a POST /api/preguntas/{id}/leida al pulsar "Ya la leí, hazme la pregunta" y transforma la tarjeta al instante.
  async function marcarTarjetaLeida(p, art, btn) {
    if (esModoVisitante()) return;
    if (btn) btn.disabled = true;
    if (art) art.dataset.enviando = "1";
    try {
      await peticion(
        `/api/preguntas/${p.id}/leida`,
        { method: "POST" },
        () => marcarTarjetaLeida(p, art, btn)
      );
      leidasLocalmente.add(String(p.id));
      p.requiere_lectura = false;
      if (art) {
        delete art.dataset.enviando;
        rellenarTarjetaPregunta(art, p, true);
      }
      mostrarAvisoGlobal("Tarjeta leída. Ya puedes responder la pregunta.");
    } catch (err) {
      if (art) delete art.dataset.enviando;
      if (btn) btn.disabled = false;
      if (err.status !== 401) {
        mostrarAvisoGlobal(err.message || "No se pudo marcar la tarjeta como leída.", true);
      }
    }
  }

  // Rellena la tarjeta con SOLO la ficha de estudio (título, definición, analogía, código en <pre><code> e idea clave).
  function rellenarTarjetaLectura(art, p) {
    const lec = p.lectura || {};
    art.dataset.modo = "lectura";
    art.className = "tarjeta-pregunta tarjeta-lectura";

    const hijos = [];
    const cab = crear("div", "lectura-cabecera");
    cab.appendChild(crear("span", "pildora pildora-azul", "Lectura previa"));
    if (lec.categoria) {
      cab.appendChild(crear("span", "pildora pildora-ok", lec.categoria));
    }
    if (lec.dificultad) {
      cab.appendChild(crear("span", "pildora pildora-neutra", lec.dificultad));
    }
    hijos.push(cab);

    if (p.motivo) {
      hijos.push(crear("p", "pregunta-motivo", `Por qué te la presento: ${limpiarTextoPlano(p.motivo)}`));
    }

    hijos.push(crear("h3", "lectura-titulo", lec.titulo || p.tema || `Tarjeta #${p.tema_id}`));

    if (lec.definicion) {
      hijos.push(crearFormateado("p", "lectura-definicion", lec.definicion));
    }

    if (lec.analogia) {
      const bloqueAnalogia = crear("div", "lectura-bloque lectura-analogia");
      bloqueAnalogia.appendChild(crear("span", "lectura-etiqueta", "Piénsalo así"));
      bloqueAnalogia.appendChild(crearFormateado("p", "lectura-cuerpo", lec.analogia));
      hijos.push(bloqueAnalogia);
    }

    if (lec.codigo) {
      const pre = crear("pre", "lectura-codigo");
      pre.appendChild(crear("code", "", lec.codigo));
      hijos.push(pre);
    }

    if (lec.idea_clave) {
      const bloqueIdea = crear("div", "lectura-bloque lectura-idea-clave");
      bloqueIdea.appendChild(crear("span", "lectura-etiqueta", "Idea clave"));
      bloqueIdea.appendChild(crearFormateado("p", "lectura-cuerpo", lec.idea_clave));
      hijos.push(bloqueIdea);
    }

    const acciones = crear("div", "lectura-acciones");
    const btn = crear("button", "btn btn-primario btn-ya-lei", "Ya la leí, hazme la pregunta");
    btn.type = "button";
    btn.addEventListener("click", () => {
      marcarTarjetaLeida(p, art, btn);
    });
    marcarSoloEscritura(btn);
    acciones.appendChild(btn);
    hijos.push(acciones);

    art.replaceChildren(...hijos);
  }

  // Rellena la tarjeta con la pregunta y sus opciones (A/B/C/D) o cuadro de texto; mueve foco si recién pasó de lectura.
  function rellenarTarjetaPregunta(art, p, enfocarPregunta = false) {
    art.dataset.modo = "pregunta";
    art.className = "tarjeta-pregunta";

    const hijos = [];
    const cab = crear("div", "pregunta-cabecera");
    cab.appendChild(crear("span", "pregunta-tema", p.tema || `Tema #${p.tema_id}`));
    const fInfo = formatearFuente(p.fuente);
    cab.appendChild(crear("span", fInfo.clase, fInfo.texto));
    hijos.push(cab);

    if (p.motivo) {
      hijos.push(crear("p", "pregunta-motivo", `Por qué te lo pregunto: ${limpiarTextoPlano(p.motivo)}`));
    }

    const pTexto = crearFormateado("p", "pregunta-texto", p.texto);
    pTexto.tabIndex = -1;
    hijos.push(pTexto);

    const cajaPista = crear("p", "caja-pista", "");
    cajaPista.hidden = true;
    const btnPista = crear("button", "btn btn-terciario", "Pedir pista");
    btnPista.type = "button";
    btnPista.addEventListener("click", async () => {
      if (esModoVisitante()) return;
      btnPista.disabled = true;
      try {
        const res = await peticion(
          `/api/preguntas/${p.id}/pista`,
          { method: "POST" },
          () => btnPista.click()
        );
        poblarTextoFormateado(cajaPista, res.pista);
        cajaPista.hidden = false;
        btnPista.textContent = res.pistas_restantes > 0 ? `Otra pista (${res.pistas_restantes})` : "Sin más pistas";
        if (res.pistas_restantes <= 0) {
          btnPista.dataset.bloqueadoPermanente = "1";
          btnPista.disabled = true;
        }
      } catch (err) {
        if (err.status !== 401) {
          mostrarAvisoGlobal(err.message || "No se pudo obtener la pista.", true);
        }
      } finally {
        if (btnPista.dataset.bloqueadoPermanente !== "1" && !esModoVisitante()) {
          btnPista.disabled = false;
        }
      }
    });
    marcarSoloEscritura(btnPista);
    const filaPista = crear("div", "tema-acciones");
    filaPista.appendChild(btnPista);
    hijos.push(filaPista, cajaPista);

    if (Array.isArray(p.opciones) && p.opciones.length > 0) {
      hijos.push(crear("p", "opciones-titulo", "Elige una opción:"));
      const grid = crear("div", "opciones-grid");
      p.opciones.forEach((opcionTexto, idx) => {
        const letra = LETRAS[idx] || String(idx + 1);
        const btn = crear("button", "btn-opcion");
        btn.type = "button";
        btn.dataset.letra = letra;
        btn.appendChild(crear("span", "opcion-letra", letra));
        btn.appendChild(crearFormateado("span", "opcion-texto", opcionTexto));
        btn.addEventListener("click", () => {
          enviarRespuesta(p.id, letra, art);
        });
        marcarSoloEscritura(btn);
        grid.appendChild(btn);
      });
      hijos.push(grid);
    } else {
      const form = crear("form", "form-respuesta");
      const inputId = `resp-preg-${p.id}`;
      const lbl = crear("label", "", "Tu respuesta");
      lbl.setAttribute("for", inputId);

      const textarea = crear("textarea", "");
      textarea.id = inputId;
      textarea.name = "respuesta";
      textarea.rows = 3;
      textarea.maxLength = 2000;
      textarea.required = true;
      textarea.placeholder = "Escribe lo que recuerdas con tus palabras...";

      const fila = crear("div", "fila-acciones-form");
      const btn = crear("button", "btn btn-primario", "Enviar respuesta");
      btn.type = "submit";
      marcarSoloEscritura(btn);
      fila.appendChild(btn);

      form.append(lbl, textarea, fila);
      form.addEventListener("submit", (ev) => {
        ev.preventDefault();
        if (esModoVisitante()) return;
        const valor = textarea.value.trim();
        if (!valor) {
          textarea.focus();
          mostrarAvisoGlobal("Escribe una respuesta antes de enviar.", true);
          return;
        }
        enviarRespuesta(p.id, valor, art);
      });
      hijos.push(form);
    }

    art.replaceChildren(...hijos);
    if (enfocarPregunta) {
      enfocar(pTexto);
    }
  }

  // Crea el contenedor <article> de una pregunta nueva eligiendo vista de lectura o pregunta directa.
  function crearTarjetaPregunta(p) {
    const art = crear("article", "tarjeta-pregunta");
    art.dataset.preguntaId = String(p.id);
    if (esModoLectura(p)) {
      rellenarTarjetaLectura(art, p);
    } else {
      rellenarTarjetaPregunta(art, p, false);
    }
    return art;
  }

  // Sincroniza #lista-preguntas con el servidor sin borrar tarjetas ya abiertas ni quitar el foco al escribir.
  function renderizarPreguntas(pendientes) {
    const cont = el("lista-preguntas");
    el("badge-pendientes").textContent = `${pendientes.length} ${pendientes.length === 1 ? "pendiente" : "pendientes"}`;

    if (pendientes.length === 0) {
      if (!cont.querySelector(".estado-vacio:not([data-cargando])") || cont.querySelector("[data-pregunta-id]")) {
        cont.replaceChildren(crearVacioPreguntas());
      }
      return;
    }

    const vacio = cont.querySelector(".estado-vacio");
    if (vacio) vacio.remove();

    const idsNuevos = new Set(pendientes.map((p) => String(p.id)));
    for (const nodo of Array.from(cont.querySelectorAll("[data-pregunta-id]"))) {
      if (!idsNuevos.has(nodo.dataset.preguntaId) && nodo.dataset.enviando !== "1") {
        nodo.remove();
      }
    }

    for (const p of pendientes) {
      const idStr = String(p.id);
      const existente = cont.querySelector(`[data-pregunta-id="${idStr}"]`);
      if (!existente) {
        cont.appendChild(crearTarjetaPregunta(p));
      } else if (existente.dataset.enviando !== "1") {
        if (existente.dataset.modo === "lectura" && !esModoLectura(p)) {
          rellenarTarjetaPregunta(existente, p, false);
        }
      }
    }
  }

  // ---- Renderizado: Progreso, brechas e historial --------------------------
  // Actualiza los contadores de avance, racha, brechas en refuerzo y últimas evaluaciones.
  function renderizarProgreso(prog, historial, brechas) {
    el("prog-temas").textContent = String(prog.temas ?? 0);
    el("prog-dominados").textContent = String(prog.dominados ?? 0);
    el("prog-respuestas").textContent = String(prog.respuestas ?? 0);
    el("prog-porcentaje").textContent =
      prog.porcentaje_aciertos !== null && prog.porcentaje_aciertos !== undefined
        ? `${prog.porcentaje_aciertos}%`
        : "—";
    if (el("prog-racha")) {
      el("prog-racha").textContent = `${Number(prog.racha_dias ?? 0)} d`;
    }

    const recEl = el("brechas-recomendacion");
    const listaBrechas = el("lista-brechas");
    if (recEl && listaBrechas && brechas) {
      poblarTextoFormateado(recEl, brechas.recomendacion || "");
      const refItems = Array.isArray(brechas.en_refuerzo) ? brechas.en_refuerzo : [];
      if (refItems.length === 0) {
        listaBrechas.replaceChildren(crear("li", "texto-suave", "Sin temas en refuerzo guiado."));
      } else {
        const nodos = refItems.map((b) => {
          const li = crear("li", "item-compacto");
          li.appendChild(crear("strong", "", b.nombre));
          li.appendChild(
            crear("span", "pildora pildora-aviso", `${pluralizar(b.fallos, "fallo", "fallos")} · fac. ${Number(b.facilidad).toFixed(2)}`)
          );
          return li;
        });
        listaBrechas.replaceChildren(...nodos);
      }
    }

    const listaDificiles = el("lista-dificiles");
    const dificiles = Array.isArray(prog.mas_dificiles) ? prog.mas_dificiles : [];
    if (dificiles.length === 0) {
      listaDificiles.replaceChildren(crear("li", "texto-suave", "Todavía no hay fallos registrados."));
    } else {
      const nodos = dificiles.map((d) => {
        const li = crear("li", "item-compacto");
        li.appendChild(crear("strong", "", d.tema));
        li.appendChild(
          crear("span", "pildora pildora-aviso", `${pluralizar(d.fallos, "fallo", "fallos")} · fac. ${Number(d.facilidad).toFixed(2)}`)
        );
        return li;
      });
      listaDificiles.replaceChildren(...nodos);
    }

    const listaHist = el("lista-historial");
    const items = Array.isArray(historial) ? historial : [];
    if (items.length === 0) {
      listaHist.replaceChildren(crear("li", "texto-suave", "Sin respuestas evaluadas todavía."));
    } else {
      const nodos = items.map((h) => {
        const li = crear("li", "item-compacto");
        li.appendChild(crear("strong", "", h.tema || "Tema"));
        const nota = Number(h.nota);
        li.appendChild(
          crear("span", `pildora ${nota >= 3 ? "pildora-ok" : "pildora-aviso"}`, `${nota}/5`)
        );
        li.appendChild(
          crearFormateado("span", "item-compacto-detalle", `${h.retroalimentacion || h.texto || ""} · ${formatearFecha(h.fecha)}`)
        );
        return li;
      });
      listaHist.replaceChildren(...nodos);
    }
  }

  // ---- Renderizado: Mis temas -----------------------------------------------
  // Envía DELETE /api/temas/{id} una vez confirmada la eliminación para borrar el tema y su historial.
  async function borrarTemaConfirmado(temaId) {
    if (esModoVisitante()) return;
    try {
      await peticion(
        `/api/temas/${temaId}`,
        { method: "DELETE" },
        () => borrarTemaConfirmado(temaId)
      );
      confirmandoBorradoId = null;
      mostrarAvisoGlobal("Tema eliminado de la memoria del agente.");
      await cargarTodo(true);
    } catch (err) {
      if (err.status !== 401) {
        mostrarAvisoGlobal(err.message || "No se pudo borrar el tema.", true);
      }
    }
  }

  async function posponerTema(t) {
    if (esModoVisitante()) return;
    try {
      await peticion(
        `/api/temas/${t.id}/posponer`,
        { method: "POST", body: JSON.stringify({ dias: 1 }) },
        () => posponerTema(t)
      );
      mostrarAvisoGlobal(`Tema «${t.nombre}» pospuesto 1 día de estudio.`);
      await cargarTodo(true);
    } catch (err) {
      if (err.status !== 401) {
        mostrarAvisoGlobal(err.message || "No se pudo posponer el tema.", true);
      }
    }
  }

  async function guardarEdicionTema(t, nombre, notas, ideaClave) {
    if (esModoVisitante()) return;
    try {
      await peticion(
        `/api/temas/${t.id}`,
        {
          method: "PATCH",
          body: JSON.stringify({ nombre, notas, idea_clave: ideaClave }),
        },
        () => guardarEdicionTema(t, nombre, notas, ideaClave)
      );
      editandoTemaId = null;
      mostrarAvisoGlobal(`Tema «${nombre}» actualizado.`);
      await cargarTodo(true);
    } catch (err) {
      if (err.status !== 401) {
        mostrarAvisoGlobal(err.message || "No se pudo editar el tema.", true);
      }
    }
  }

  // Muestra cada tema guardado con filtro, edición inline, posposición y confirmación de borrado.
  function renderizarTemas(temas, forzar = false) {
    temasCache = temas;
    el("badge-temas").textContent = pluralizar(temas.length, "tema", "temas");
    const cont = el("lista-temas");
    if (!forzar && (contieneFoco(cont) || confirmandoBorradoId !== null || editandoTemaId !== null)) {
      return;
    }

    const q = (el("filtro-temas") ? el("filtro-temas").value : "").trim().toLowerCase();
    const tipoFiltro = el("filtro-temas-tipo") ? el("filtro-temas-tipo").value : "";
    const filtrados = temas.filter((t) => {
      if (tipoFiltro && tipoEfectivoTema(t) !== tipoFiltro) {
        return false;
      }
      if (!q) return true;
      const texto = `${t.nombre || ""} ${t.notas || ""} ${t.lenguaje || ""} ${t.etiquetas || ""} ${t.categoria || ""}`.toLowerCase();
      return texto.includes(q);
    });

    if (filtrados.length === 0) {
      cont.replaceChildren(
        crear("p", "estado-vacio", temas.length === 0 ? "Todavía no hay temas en memoria. Agrega uno arriba." : "Ningún tema coincide con el filtro.")
      );
      return;
    }

    const ahoraMs = Date.now();
    const nodos = filtrados.map((t) => {
      const art = crear("article", "tarjeta-tema");
      const filaSup = crear("div", "tema-fila-superior");
      filaSup.appendChild(crear("span", "tema-nombre", t.nombre));

      const pildoras = crear("div", "resultado-meta");
      let etiquetaOrigen = "Propio";
      let claseOrigen = "pildora-azul";
      if (t.origen === "devcards") {
        etiquetaOrigen = `DevCards${t.categoria ? " · " + t.categoria : ""}`;
        claseOrigen = "pildora-ok";
      } else if (t.tipo === "codigo") {
        etiquetaOrigen = `Código${t.lenguaje ? " · " + t.lenguaje : ""}`;
      } else if (t.tipo === "material") {
        etiquetaOrigen = "Apuntes";
      }
      pildoras.appendChild(crear("span", `pildora ${claseOrigen}`, etiquetaOrigen));
      if (t.en_refuerzo) {
        pildoras.appendChild(crear("span", "pildora pildora-aviso", "En refuerzo"));
      }
      filaSup.appendChild(pildoras);
      art.appendChild(filaSup);

      if (t.notas) {
        const resumen = t.notas.length > 220 ? `${t.notas.slice(0, 220)}…` : t.notas;
        art.appendChild(crearFormateado("p", "tema-notas", resumen));
      }

      if (t.codigo) {
        const pre = crear("pre", "lectura-codigo");
        const muestra = t.codigo.length > 220 ? `${t.codigo.slice(0, 220)}…` : t.codigo;
        pre.appendChild(crear("code", "", muestra));
        art.appendChild(pre);
      }

      if (editandoTemaId === t.id) {
        const formEd = crear("form", "form-edicion-inline");
        const inNom = crear("input", "");
        inNom.type = "text";
        inNom.value = t.nombre || "";
        inNom.required = true;
        inNom.setAttribute("aria-label", "Nuevo nombre del tema");

        const inNotas = crear("textarea", "");
        inNotas.rows = 2;
        inNotas.value = t.notas || "";
        inNotas.setAttribute("aria-label", "Nuevas notas del tema");

        const inIdea = crear("input", "");
        inIdea.type = "text";
        inIdea.value = t.idea_clave || "";
        inIdea.placeholder = "Idea clave (opcional)";
        inIdea.setAttribute("aria-label", "Idea clave");

        const filaEd = crear("div", "tema-acciones");
        const btnG = crear("button", "btn btn-primario", "Guardar");
        btnG.type = "submit";
        const btnC = crear("button", "btn btn-terciario", "Cancelar");
        btnC.type = "button";
        btnC.addEventListener("click", () => {
          editandoTemaId = null;
          renderizarTemas(temasCache, true);
        });
        filaEd.append(btnG, btnC);
        formEd.append(inNom, inNotas, inIdea, filaEd);
        formEd.addEventListener("submit", (ev) => {
          ev.preventDefault();
          guardarEdicionTema(t, inNom.value.trim(), inNotas.value, inIdea.value);
        });
        art.appendChild(formEd);
        return art;
      }

      const meta = crear("div", "tema-meta");
      const repasoD = parsearFecha(t.proximo_repaso);
      const vencido = repasoD ? repasoD.getTime() <= ahoraMs : false;
      meta.appendChild(
        crear(
          "span",
          "",
          `Repaso: ${vencido ? "ahora (" + formatearRelativo(t.proximo_repaso) + ")" : formatearRelativo(t.proximo_repaso)}`
        )
      );
      meta.appendChild(crear("span", "", `Intervalo: ${Number(t.intervalo_dias).toFixed(1)}d`));
      meta.appendChild(crear("span", "", `Facilidad: ${Number(t.facilidad).toFixed(2)}`));
      meta.appendChild(crear("span", "", `Aciertos/Fallos: ${t.aciertos}/${t.fallos}`));
      art.appendChild(meta);

      const acciones = crear("div", "tema-acciones");
      if (confirmandoBorradoId === t.id) {
        const btnConfirmar = crear("button", "btn btn-peligro", "Confirmar borrado");
        btnConfirmar.type = "button";
        btnConfirmar.addEventListener("click", () => {
          borrarTemaConfirmado(t.id);
        });
        marcarSoloEscritura(btnConfirmar);
        const btnCancelar = crear("button", "btn btn-terciario", "Cancelar");
        btnCancelar.type = "button";
        btnCancelar.addEventListener("click", () => {
          confirmandoBorradoId = null;
          renderizarTemas(temasCache, true);
        });
        acciones.append(btnConfirmar, btnCancelar);
      } else {
        const btnPosponer = crear("button", "btn btn-terciario", "Posponer 1d");
        btnPosponer.type = "button";
        btnPosponer.addEventListener("click", () => posponerTema(t));
        marcarSoloEscritura(btnPosponer);

        const btnEditar = crear("button", "btn btn-terciario", "Editar");
        btnEditar.type = "button";
        btnEditar.addEventListener("click", () => {
          if (esModoVisitante()) return;
          editandoTemaId = t.id;
          renderizarTemas(temasCache, true);
        });
        marcarSoloEscritura(btnEditar);

        const btnBorrar = crear("button", "btn btn-terciario", "Borrar");
        btnBorrar.type = "button";
        btnBorrar.setAttribute("aria-label", `Borrar tema ${t.nombre}`);
        btnBorrar.addEventListener("click", () => {
          if (esModoVisitante()) return;
          confirmandoBorradoId = t.id;
          renderizarTemas(temasCache, true);
        });
        marcarSoloEscritura(btnBorrar);
        acciones.append(btnPosponer, btnEditar, btnBorrar);
      }
      art.appendChild(acciones);
      return art;
    });

    cont.replaceChildren(...nodos);
  }

  // ---- Renderizado: Colecciones personalizadas ------------------------------
  async function alternarColeccion(col, btn) {
    if (esModoVisitante()) return;
    const nuevo = !col.activa;
    btn.disabled = true;
    try {
      await peticion(
        `/api/colecciones/${col.id}`,
        { method: "PATCH", body: JSON.stringify({ activa: nuevo }) },
        () => alternarColeccion(col, btn)
      );
      mostrarAvisoGlobal(`Colección «${col.nombre}» ${nuevo ? "activada" : "pausada"}.`);
      await cargarTodo(true);
    } catch (err) {
      if (err.status !== 401) {
        mostrarAvisoGlobal(err.message || "No se pudo actualizar la colección.", true);
      }
    } finally {
      if (!esModoVisitante()) btn.disabled = false;
    }
  }

  async function exportarColeccionArchivo(col, formato) {
    try {
      const resp = await fetch(`/api/colecciones/${col.id}/exportar?formato=${formato}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const contenido = formato === "json" ? JSON.stringify(await resp.json(), null, 2) : await resp.text();
      const blob = new Blob([contenido], { type: formato === "json" ? "application/json" : "text/markdown" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const ext = formato === "anki" ? "tsv" : formato;
      a.download = `${col.nombre.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.${ext}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      mostrarAvisoGlobal(`Colección «${col.nombre}» exportada en ${formato.toUpperCase()}.`);
    } catch (err) {
      mostrarAvisoGlobal(err.message || "No se pudo exportar la colección.", true);
    }
  }

  async function borrarColeccion(col) {
    if (esModoVisitante()) return;
    try {
      await peticion(
        `/api/colecciones/${col.id}`,
        { method: "DELETE" },
        () => borrarColeccion(col)
      );
      mostrarAvisoGlobal(`Colección «${col.nombre}» eliminada.`);
      await cargarTodo(true);
    } catch (err) {
      if (err.status !== 401) {
        mostrarAvisoGlobal(err.message || "No se pudo eliminar la colección.", true);
      }
    }
  }

  function renderizarColecciones(cols, forzar = false) {
    coleccionesCache = cols;
    const badge = el("badge-colecciones");
    if (badge) {
      badge.textContent = pluralizar(cols.length, "colección", "colecciones");
    }
    const sel = el("tema-coleccion");
    if (sel && document.activeElement !== sel) {
      const valorPrev = sel.value;
      const opciones = [crear("option", "", "Sin colección")];
      opciones[0].value = "";
      for (const c of cols) {
        const opt = crear("option", "", c.nombre);
        opt.value = String(c.id);
        opciones.push(opt);
      }
      sel.replaceChildren(...opciones);
      sel.value = valorPrev;
    }

    const cont = el("lista-colecciones");
    if (!cont || (!forzar && contieneFoco(cont))) return;
    if (cols.length === 0) {
      cont.replaceChildren(crear("p", "estado-vacio", "Sin colecciones creadas todavía."));
      return;
    }

    const nodos = cols.map((c) => {
      const fila = crear("div", "item-mazo");
      const info = crear("div", "mazo-info");
      const nombreFila = crear("div", "mazo-nombre-fila");
      nombreFila.appendChild(crear("span", "mazo-nombre", c.nombre));
      nombreFila.appendChild(
        crear("span", `pildora ${c.activa ? "pildora-ok" : "pildora-neutra"}`, c.activa ? "Activa" : "Pausada")
      );
      info.appendChild(nombreFila);
      const desc = c.descripcion ? `${c.descripcion} · ` : "";
      info.appendChild(
        crear(
          "div",
          "mazo-cifras",
          `${desc}${pluralizar(c.temas, "ficha", "fichas")} · ${pluralizar(c.dominados, "dominada", "dominadas")}`
        )
      );

      const acciones = crear("div", "tema-acciones");
      const btnEst = crear("button", "btn-interruptor", c.activa ? "Pausar" : "Activar");
      btnEst.type = "button";
      btnEst.setAttribute("aria-pressed", c.activa ? "true" : "false");
      btnEst.setAttribute("aria-label", `${c.activa ? "Pausar" : "Activar"} colección ${c.nombre}`);
      btnEst.addEventListener("click", () => alternarColeccion(c, btnEst));
      marcarSoloEscritura(btnEst);

      const btnJson = crear("button", "btn btn-terciario", "JSON");
      btnJson.type = "button";
      btnJson.addEventListener("click", () => exportarColeccionArchivo(c, "json"));

      const btnMd = crear("button", "btn btn-terciario", "MD");
      btnMd.type = "button";
      btnMd.addEventListener("click", () => exportarColeccionArchivo(c, "md"));

      const btnAnki = crear("button", "btn btn-terciario", "Anki");
      btnAnki.type = "button";
      btnAnki.addEventListener("click", () => exportarColeccionArchivo(c, "anki"));

      const btnDel = crear("button", "btn btn-terciario", "Borrar");
      btnDel.type = "button";
      btnDel.addEventListener("click", () => borrarColeccion(c));
      marcarSoloEscritura(btnDel);

      acciones.append(btnEst, btnJson, btnMd, btnAnki, btnDel);
      fila.append(info, acciones);
      return fila;
    });
    cont.replaceChildren(...nodos);
  }

  // ---- Renderizado: Mazos DevCards ------------------------------------------
  // Envía PUT /api/mazos/{categoria} al pulsar el botón Activar/Pausar de una categoría DevCards.
  async function alternarMazo(mazo, btn) {
    if (esModoVisitante()) return;
    const nuevoEstado = !mazo.activo;
    btn.disabled = true;
    try {
      await peticion(
        `/api/mazos/${encodeURIComponent(mazo.categoria)}`,
        {
          method: "PUT",
          body: JSON.stringify({ activo: nuevoEstado }),
        },
        () => alternarMazo(mazo, btn)
      );
      mostrarAvisoGlobal(`Mazo «${mazo.categoria}» ${nuevoEstado ? "activado" : "pausado"}.`);
      await cargarTodo(true);
    } catch (err) {
      if (err.status !== 401) {
        mostrarAvisoGlobal(err.message || "No se pudo actualizar el mazo.", true);
      }
    } finally {
      if (!esModoVisitante()) btn.disabled = false;
    }
  }

  // Dibuja la lista de las 42 categorías DevCards aplicando el filtro escrito por el usuario en el buscador.
  function renderizarMazos(mazos, forzar = false) {
    mazosCache = mazos;
    const totalTarjetas = mazos.reduce((acc, m) => acc + Number(m.tarjetas || 0), 0);
    const totalActivos = mazos.filter((m) => m.activo).length;
    el("resumen-mazos").textContent = `${pluralizar(totalActivos, "activo", "activos")} de ${mazos.length} · ${totalTarjetas.toLocaleString("es")} tarjetas`;

    const cont = el("lista-mazos");
    if (!forzar && contieneFoco(cont)) {
      return;
    }

    const filtro = (el("filtro-mazos").value || "").trim().toLowerCase();
    const filtrados = filtro
      ? mazos.filter((m) => String(m.categoria).toLowerCase().includes(filtro))
      : mazos;

    if (filtrados.length === 0) {
      cont.replaceChildren(crear("p", "estado-vacio", "Ningún mazo coincide con ese filtro."));
      return;
    }

    const nodos = filtrados.map((m) => {
      const fila = crear("div", "item-mazo");
      const info = crear("div", "mazo-info");
      const nombreFila = crear("div", "mazo-nombre-fila");
      nombreFila.appendChild(crear("span", "mazo-nombre", m.categoria));
      if (m.activo) {
        nombreFila.appendChild(crear("span", "pildora pildora-ok", "Activo"));
      }
      info.appendChild(nombreFila);
      info.appendChild(
        crear("div", "mazo-cifras", `${m.introducidas} / ${m.tarjetas} tarjetas vistas`)
      );

      const btn = crear("button", "btn-interruptor", m.activo ? "Pausar" : "Activar");
      btn.type = "button";
      btn.setAttribute("aria-pressed", m.activo ? "true" : "false");
      btn.setAttribute(
        "aria-label",
        `${m.activo ? "Pausar" : "Activar"} mazo ${m.categoria}`
      );
      btn.addEventListener("click", () => alternarMazo(m, btn));
      marcarSoloEscritura(btn);

      fila.append(info, btn);
      return fila;
    });

    cont.replaceChildren(...nodos);
  }

  // ---- Renderizado: Bitácora ------------------------------------------------
  // Pinta las últimas anotaciones del diario interno del agente (de más nueva a más antigua).
  function renderizarBitacora(entradas) {
    const lista = el("lista-bitacora");
    if (!Array.isArray(entradas) || entradas.length === 0) {
      lista.replaceChildren(crear("li", "estado-vacio", "Aún no hay registros en la bitácora."));
      return;
    }

    const nodos = entradas.map((b) => {
      const li = crear("li", "item-bitacora");
      li.appendChild(crear("span", claseTipoBitacora(b.tipo), etiquetaTipoBitacora(b.tipo)));
      li.appendChild(crear("span", "bitacora-hora", formatearFecha(b.fecha)));
      li.appendChild(crearFormateado("p", "bitacora-detalle", b.detalle));
      return li;
    });
    lista.replaceChildren(...nodos);
  }

  // ---- Acciones principales -------------------------------------------------
  // Fuerza una ronda inmediata del agente (POST /api/ciclo) para la demostración en vivo sin esperar al reloj.
  async function ejecutarCicloAhora() {
    if (esModoVisitante()) return;
    const btn = el("btn-ciclo");
    btn.disabled = true;
    try {
      const res = await peticion(
        "/api/ciclo",
        { method: "POST" },
        () => ejecutarCicloAhora()
      );
      const creadas = Array.isArray(res.preguntas_creadas) ? res.preguntas_creadas.length : 0;
      mostrarAvisoGlobal(
        `Ciclo ejecutado: ${pluralizar(creadas, "pregunta nueva", "preguntas nuevas")}, ${pluralizar(res.pendientes, "pendiente", "pendientes")}, ${pluralizar(res.vencidos, "tema vencido", "temas vencidos")}.`
      );
      await cargarTodo(true);
    } catch (err) {
      if (err.status !== 401) {
        mostrarAvisoGlobal(err.message || "Error al ejecutar el ciclo.", true);
      }
    } finally {
      if (!esModoVisitante()) btn.disabled = false;
    }
  }

  // Procesa el formulario de "Mis temas" validando nombre >= 2 letras y enviando POST /api/temas.
  async function manejarAgregarTema(evento) {
    evento.preventDefault();
    if (esModoVisitante()) return;
    const inputNombre = el("tema-nombre");
    const inputNotas = el("tema-notas");
    const selectCol = el("tema-coleccion");
    const btn = el("btn-agregar-tema");
    const estadoInline = el("estado-form-tema");

    const nombre = inputNombre.value.trim();
    const notas = inputNotas.value.trim();
    const coleccionId = selectCol && selectCol.value ? Number(selectCol.value) : null;
    if (nombre.length < 2) {
      estadoInline.textContent = "El nombre debe tener al menos 2 caracteres.";
      estadoInline.className = "estado-inline es-error";
      inputNombre.focus();
      return;
    }

    const enviar = async () => {
      btn.disabled = true;
      estadoInline.textContent = "Guardando tema...";
      estadoInline.className = "estado-inline";
      try {
        const tema = await peticion(
          "/api/temas",
          {
            method: "POST",
            body: JSON.stringify({ nombre, notas, coleccion_id: coleccionId }),
          },
          enviar
        );
        inputNombre.value = "";
        inputNotas.value = "";
        estadoInline.textContent = `Tema «${tema.nombre}» guardado. El agente lo preguntará en su próximo ciclo.`;
        estadoInline.className = "estado-inline";
        mostrarAvisoGlobal(`Tema «${tema.nombre}» agregado.`);
        await cargarTodo(true);
      } catch (err) {
        if (err.status !== 401) {
          estadoInline.textContent = err.message || "No se pudo guardar el tema.";
          estadoInline.className = "estado-inline es-error";
        } else {
          estadoInline.textContent = "";
        }
      } finally {
        if (!esModoVisitante()) btn.disabled = false;
      }
    };

    await enviar();
  }

  async function manejarEstudiarCodigo(evento) {
    evento.preventDefault();
    if (esModoVisitante()) return;
    const titulo = el("codigo-titulo").value.trim();
    const lenguaje = el("codigo-lenguaje").value;
    const coleccion = el("codigo-coleccion").value.trim() || "Código estudiado";
    const codigo = el("codigo-texto").value;
    const btn = el("btn-estudiar-codigo");
    const estado = el("estado-form-codigo");

    const enviar = async () => {
      btn.disabled = true;
      estado.textContent = "Analizando código y creando fichas...";
      estado.className = "estado-inline";
      try {
        const res = await peticion(
          "/api/estudiar/codigo",
          {
            method: "POST",
            body: JSON.stringify({ codigo, titulo, lenguaje, coleccion }),
          },
          enviar
        );
        el("codigo-titulo").value = "";
        el("codigo-texto").value = "";
        const n = Array.isArray(res.creadas) ? res.creadas.length : 0;
        estado.textContent = `${pluralizar(n, "ficha", "fichas")} de código ${n === 1 ? "creada" : "creadas"} (${formatearEvaluador(res.fuente)}).`;
        mostrarAvisoGlobal(`${pluralizar(n, "ficha", "fichas")} de código ${n === 1 ? "lista" : "listas"} para estudiar.`);
        await cargarTodo(true);
      } catch (err) {
        if (err.status !== 401) {
          estado.textContent = err.message || "No se pudo procesar el código.";
          estado.className = "estado-inline es-error";
        } else {
          estado.textContent = "";
        }
      } finally {
        if (!esModoVisitante()) btn.disabled = false;
      }
    };
    await enviar();
  }

  async function manejarIngestarMaterial(evento) {
    evento.preventDefault();
    if (esModoVisitante()) return;
    const titulo = el("material-titulo").value.trim();
    const coleccion = el("material-coleccion").value.trim() || "Material de estudio";
    const contenido = el("material-texto").value;
    const btn = el("btn-ingestar-material");
    const estado = el("estado-form-material");

    const enviar = async () => {
      btn.disabled = true;
      estado.textContent = "Generando fichas desde tus apuntes...";
      estado.className = "estado-inline";
      try {
        const res = await peticion(
          "/api/estudiar/material",
          {
            method: "POST",
            body: JSON.stringify({ contenido, titulo, coleccion }),
          },
          enviar
        );
        el("material-titulo").value = "";
        el("material-texto").value = "";
        const n = Array.isArray(res.creadas) ? res.creadas.length : 0;
        estado.textContent = `${pluralizar(n, "ficha", "fichas")} ${n === 1 ? "generada" : "generadas"} (${formatearEvaluador(res.fuente)}).`;
        mostrarAvisoGlobal(`${pluralizar(n, "ficha", "fichas")} de estudio ${n === 1 ? "añadida" : "añadidas"}.`);
        await cargarTodo(true);
      } catch (err) {
        if (err.status !== 401) {
          estado.textContent = err.message || "No se pudo procesar el material.";
          estado.className = "estado-inline es-error";
        } else {
          estado.textContent = "";
        }
      } finally {
        if (!esModoVisitante()) btn.disabled = false;
      }
    };
    await enviar();
  }

  async function manejarCrearColeccion(evento) {
    evento.preventDefault();
    if (esModoVisitante()) return;
    const nombre = el("coleccion-nombre").value.trim();
    const descripcion = el("coleccion-desc").value.trim();
    const btn = el("btn-crear-coleccion");
    const estado = el("estado-form-coleccion");

    const enviar = async () => {
      btn.disabled = true;
      estado.textContent = "Creando colección...";
      estado.className = "estado-inline";
      try {
        const col = await peticion(
          "/api/colecciones",
          { method: "POST", body: JSON.stringify({ nombre, descripcion }) },
          enviar
        );
        el("coleccion-nombre").value = "";
        el("coleccion-desc").value = "";
        estado.textContent = `Colección «${col.nombre}» creada.`;
        mostrarAvisoGlobal(`Colección «${col.nombre}» creada.`);
        await cargarTodo(true);
      } catch (err) {
        if (err.status !== 401) {
          estado.textContent = err.message || "No se pudo crear la colección.";
          estado.className = "estado-inline es-error";
        } else {
          estado.textContent = "";
        }
      } finally {
        if (!esModoVisitante()) btn.disabled = false;
      }
    };
    await enviar();
  }

  async function manejarImportarMazo(evento) {
    evento.preventDefault();
    if (esModoVisitante()) return;
    const formato = el("importar-formato").value;
    const nombreColeccion = el("importar-nombre").value.trim();
    const datos = el("importar-datos").value;
    const btn = el("btn-ejecutar-importar");
    const estado = el("estado-form-importar");

    const enviar = async () => {
      btn.disabled = true;
      estado.textContent = "Importando mazo...";
      estado.className = "estado-inline";
      try {
        const res = await peticion(
          "/api/colecciones/importar",
          { method: "POST", body: JSON.stringify({ datos, formato, nombre_coleccion: nombreColeccion }) },
          enviar
        );
        el("importar-datos").value = "";
        el("importar-nombre").value = "";
        const n = Array.isArray(res.importados) ? res.importados.length : 0;
        const omit = Number(res.omitidos || 0);
        estado.textContent = `${n === 1 ? "Importada" : "Importadas"} ${pluralizar(n, "ficha", "fichas")} (${omit} ${omit === 1 ? "omitida" : "omitidas"}).`;
        mostrarAvisoGlobal(`Importación completada: ${pluralizar(n, "ficha", "fichas")}.`);
        await cargarTodo(true);
      } catch (err) {
        if (err.status !== 401) {
          estado.textContent = err.message || "No se pudo importar el mazo.";
          estado.className = "estado-inline es-error";
        } else {
          estado.textContent = "";
        }
      } finally {
        if (!esModoVisitante()) btn.disabled = false;
      }
    };
    await enviar();
  }

  function renderizarPlanYSimulacros(plan, examenes) {
    if (plan && el("badge-meta-hoy")) {
      el("badge-meta-hoy").textContent = `${plan.respondidas_hoy} / ${plan.meta_diaria} hoy`;
      poblarTextoFormateado(el("plan-recomendacion"), plan.recomendacion || "");
      el("plan-barra").style.width = `${plan.progreso_meta_pct || 0}%`;
      el("plan-barra-wrap").setAttribute("aria-valuenow", String(plan.progreso_meta_pct || 0));
      const grid = el("plan-pronostico");
      if (grid && Array.isArray(plan.pronostico_7_dias)) {
        const nodos = plan.pronostico_7_dias.map((d, idx) =>
          crear("span", "pildora pildora-neutra", `${idx === 0 ? "Hoy" : formatearDiaMes(d.fecha)}: ${d.vencen}`)
        );
        grid.replaceChildren(...nodos);
      }
    }
    const lista = el("lista-examenes");
    if (lista) {
      if (!Array.isArray(examenes) || examenes.length === 0) {
        lista.replaceChildren(crear("li", "texto-suave", "Sin simulacros realizados todavía."));
      } else {
        const nodos = examenes.map((ex) => {
          const li = crear("li", "item-compacto");
          li.appendChild(crear("strong", "", ex.titulo));
          const txt = ex.estado === "completada"
            ? `${ex.correctas}/${ex.total_preguntas} (${ex.porcentaje_aciertos ?? 0}%) · prom. ${ex.nota_promedio}/5`
            : `${ex.respondidas}/${ex.total_preguntas} en curso`;
          li.appendChild(crear("span", `pildora ${ex.estado === "completada" ? "pildora-ok" : "pildora-azul"}`, txt));
          return li;
        });
        lista.replaceChildren(...nodos);
      }
    }
  }

  async function manejarEstudiarDiff(evento) {
    evento.preventDefault();
    if (esModoVisitante()) return;
    const titulo = el("diff-titulo").value.trim();
    const coleccion = el("diff-coleccion").value.trim() || "Cambios Git (Diff)";
    const diffTexto = el("diff-texto").value;
    const btn = el("btn-estudiar-diff");
    const estado = el("estado-form-diff");

    const enviar = async () => {
      btn.disabled = true;
      estado.textContent = "Analizando git diff...";
      estado.className = "estado-inline";
      try {
        const res = await peticion(
          "/api/estudiar/diff",
          { method: "POST", body: JSON.stringify({ diff_texto: diffTexto, titulo, coleccion }) },
          enviar
        );
        el("diff-titulo").value = "";
        el("diff-texto").value = "";
        const n = Array.isArray(res.creadas) ? res.creadas.length : 0;
        estado.textContent = `${pluralizar(n, "ficha", "fichas")} ${n === 1 ? "extraída" : "extraídas"} del diff (${formatearEvaluador(res.fuente)}).`;
        mostrarAvisoGlobal(`${pluralizar(n, "ficha", "fichas")} de diff ${n === 1 ? "guardada" : "guardadas"}.`);
        await cargarTodo(true);
      } catch (err) {
        if (err.status !== 401) {
          estado.textContent = err.message || "No se pudo procesar el diff.";
          estado.className = "estado-inline es-error";
        } else {
          estado.textContent = "";
        }
      } finally {
        if (!esModoVisitante()) btn.disabled = false;
      }
    };
    await enviar();
  }

  async function manejarIniciarSimulacro(evento) {
    evento.preventDefault();
    if (esModoVisitante()) return;
    const titulo = el("sim-titulo").value.trim() || "Simulacro rápido";
    const cantidad = Number(el("sim-cantidad").value || 5);
    const soloBrechas = Boolean(el("sim-solo-brechas").checked);
    const btn = el("btn-iniciar-simulacro");
    const estado = el("estado-form-simulacro");

    const enviar = async () => {
      btn.disabled = true;
      estado.textContent = "Preparando simulacro...";
      estado.className = "estado-inline";
      try {
        const res = await peticion(
          "/api/examenes",
          { method: "POST", body: JSON.stringify({ titulo, cantidad, solo_brechas: soloBrechas }) },
          enviar
        );
        const n = Array.isArray(res.preguntas) ? res.preguntas.length : 0;
        estado.textContent = `Simulacro creado con ${pluralizar(n, "pregunta", "preguntas")} en «Estudiar».`;
        mostrarAvisoGlobal(`Simulacro «${titulo}» listo (${pluralizar(n, "pregunta", "preguntas")}).`);
        await cargarTodo(true);
      } catch (err) {
        if (err.status !== 401) {
          estado.textContent = err.message || "No se pudo iniciar el simulacro.";
          estado.className = "estado-inline es-error";
        } else {
          estado.textContent = "";
        }
      } finally {
        if (!esModoVisitante()) btn.disabled = false;
      }
    };
    await enviar();
  }

  function activarTabCarga(tabId) {
    const mapa = [
      { tab: "tab-nota", panel: "panel-nota" },
      { tab: "tab-codigo", panel: "panel-codigo" },
      { tab: "tab-material", panel: "panel-material" },
      { tab: "tab-diff", panel: "panel-diff" },
    ];
    for (const item of mapa) {
      const activo = item.tab === tabId;
      const t = el(item.tab);
      const p = el(item.panel);
      if (t) t.setAttribute("aria-selected", activo ? "true" : "false");
      if (p) p.hidden = !activo;
    }
  }

  // Consulta en paralelo los endpoints de lectura para mantener sincronizada toda la página cada 5 segundos.
  async function cargarTodo(forzar = false) {
    if (recargaEnCurso && !forzar) return;
    recargaEnCurso = true;
    try {
      const [estado, pendientes, temas, colecciones, mazos, progreso, brechas, plan, examenes, historial, bitacora] = await Promise.all([
        peticion("/api/estado"),
        peticion("/api/preguntas/pendientes"),
        peticion("/api/temas"),
        peticion("/api/colecciones"),
        peticion("/api/mazos"),
        peticion("/api/progreso"),
        peticion("/api/brechas"),
        peticion("/api/plan"),
        peticion("/api/examenes?limite=5"),
        peticion("/api/historial?limite=6"),
        peticion("/api/bitacora?limite=40"),
      ]);

      renderizarEstado(estado);
      renderizarPreguntas(pendientes);
      renderizarTemas(temas, forzar);
      renderizarColecciones(colecciones, forzar);
      renderizarMazos(mazos, forzar);
      renderizarProgreso(progreso, historial, brechas);
      renderizarPlanYSimulacros(plan, examenes);
      renderizarBitacora(bitacora);
    } catch (err) {
      mostrarAvisoGlobal(err.message || "No se pudo consultar el estado del agente.", true);
    } finally {
      recargaEnCurso = false;
    }
  }

  // Arranca el refresco periódico solo mientras la pestaña está visible.
  function iniciarRefresco() {
    if (idIntervaloRefresco !== null || document.visibilityState === "hidden") return;
    idIntervaloRefresco = setInterval(() => {
      if (document.visibilityState === "visible") {
        cargarTodo(false);
      }
    }, INTERVALO_REFRESCO_MS);
  }

  // Detiene el refresco periódico cuando la pestaña queda oculta.
  function detenerRefresco() {
    if (idIntervaloRefresco !== null) {
      clearInterval(idIntervaloRefresco);
      idIntervaloRefresco = null;
    }
  }

  // Pausa o reanuda las peticiones periódicas según la visibilidad de la pestaña.
  function manejarCambioVisibilidad() {
    if (document.visibilityState === "hidden") {
      detenerRefresco();
    } else {
      cargarTodo(false);
      iniciarRefresco();
    }
  }

  // Conecta todos los eventos de botones y formularios al cargar la página y arranca el refresco controlado por visibilidad.
  function iniciar() {
    el("btn-ciclo").addEventListener("click", ejecutarCicloAhora);
    el("btn-token").addEventListener("click", () => abrirDialogoToken(""));
    if (el("btn-tengo-clave")) {
      el("btn-tengo-clave").addEventListener("click", () => abrirDialogoToken(""));
    }
    el("btn-cerrar-token").addEventListener("click", cerrarDialogoToken);
    el("btn-limpiar-token").addEventListener("click", () => {
      guardarToken("");
      accesoAbiertoVerificado = false;
      editandoTemaId = null;
      confirmandoBorradoId = null;
      el("input-token").value = "";
      aplicarModoVisitante();
      mostrarAvisoGlobal("Clave borrada de este navegador.");
      cerrarDialogoToken();
      cargarTodo(true);
    });
    el("form-token").addEventListener("submit", manejarEnvioToken);
    el("form-tema").addEventListener("submit", manejarAgregarTema);
    if (el("form-codigo")) el("form-codigo").addEventListener("submit", manejarEstudiarCodigo);
    if (el("form-material")) el("form-material").addEventListener("submit", manejarIngestarMaterial);
    if (el("form-diff")) el("form-diff").addEventListener("submit", manejarEstudiarDiff);
    if (el("form-simulacro")) el("form-simulacro").addEventListener("submit", manejarIniciarSimulacro);
    if (el("form-coleccion")) el("form-coleccion").addEventListener("submit", manejarCrearColeccion);
    if (el("form-importar")) el("form-importar").addEventListener("submit", manejarImportarMazo);
    if (el("btn-toggle-importar")) {
      el("btn-toggle-importar").addEventListener("click", () => {
        const panel = el("panel-importar");
        const abierto = !panel.hidden;
        panel.hidden = abierto;
        el("btn-toggle-importar").setAttribute("aria-expanded", abierto ? "false" : "true");
      });
    }
    for (const idTab of ["tab-nota", "tab-codigo", "tab-material", "tab-diff"]) {
      if (el(idTab)) {
        el(idTab).addEventListener("click", () => activarTabCarga(idTab));
      }
    }
    if (el("filtro-temas")) {
      el("filtro-temas").addEventListener("input", () => renderizarTemas(temasCache, true));
    }
    if (el("filtro-temas-tipo")) {
      el("filtro-temas-tipo").addEventListener("change", () => renderizarTemas(temasCache, true));
    }
    el("filtro-mazos").addEventListener("input", () => {
      renderizarMazos(mazosCache, true);
    });

    aplicarModoVisitante();
    document.addEventListener("visibilitychange", manejarCambioVisibilidad);
    cargarTodo(true);
    iniciarRefresco();
  }

  document.addEventListener("DOMContentLoaded", iniciar);
})();
