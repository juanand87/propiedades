"use client";
import { useCallback, useEffect, useState } from "react";
import { request, send, date } from "@/lib/estate-api";
type Source = {
  id: string;
  name: string;
  origin: string;
  platform: string;
  status: string;
  adapter_override: string | null;
  adapter_ready: boolean;
  min_gap_seconds: number;
  notes: string;
  revision: number;
  total: number;
  properties_registered: number;
  properties_imported: number;
  properties_published: number;
  discovery_tasks: number;
  discovery_progress?: {
    operation: string;
    status: string;
    last_error: string | null;
    last_success_at: string | null;
    next_check_at: string;
    order: string;
    pages_reviewed: number;
    total_pages: number | null;
    properties_seen: number;
    properties_found: number;
    complete: boolean;
    cycle_started: string | null;
  }[];
  due: number;
  leased: number;
  next_check_at: string | null;
  last_success_at: string | null;
  capacity_48h: number;
  schedule_enabled: boolean;
};
type Summary = {
  worker_enabled: boolean;
  processor_revision: number;
  processor_setting: string;
  sync_ready: boolean;
  cycle_hours: number;
  global_concurrency: number;
  runtime?: { last_tick_at: string | null };
  sources: Source[];
  platforms: { key: string; label: string; ready: boolean }[];
  adapters: { key: string; platform: string; label: string }[];
};
type Item = {
  id: string;
  external_id: string;
  url: string;
  status: string;
  next_check_at: string;
  last_success_at: string | null;
  last_error: string | null;
  failures: number;
  property_id?: string;
  slug?: string;
  publication_status?: string;
};
const empty = {
  name: "",
  origin: "https://",
  platform: "unknown",
  status: "pending",
  adapter_override: "",
  min_gap_seconds: 30,
  notes: "",
  revision: 0,
  reviewed: false,
  schedule_enabled: false,
};
export function ImportsAdmin() {
  const [data, setData] = useState<Summary | null>(null),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [editing, setEditing] = useState<string | null | undefined>(undefined),
    [form, setForm] = useState(empty),
    [sourceId, setSourceId] = useState(""),
    [items, setItems] = useState<{
      items: Item[];
      runs: {
        id: string;
        finished_at: string;
        outcome: string;
        message: string;
      }[];
      total: number;
      page: number;
    } | null>(null),
    [page, setPage] = useState(1),
    [externalId, setExternalId] = useState(""),
    [url, setUrl] = useState(""),
    [trialIds, setTrialIds] = useState("");
  const load = useCallback(async () => {
    try {
      setData(await request("/admin/imports"));
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    let alive = true;
    const poll = () =>
      request("/admin/imports")
        .then((r) => {
          if (alive) setData(r);
        })
        .catch((e) => {
          if (alive) setError(e.message);
        });
    void poll();
    const timer = setInterval(poll, 30000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    if (!sourceId) return;
    let alive = true;
    const poll = () =>
      request(`/admin/imports/sources/${sourceId}?page=${page}`)
        .then((r) => {
          if (alive) setItems(r);
        })
        .catch((e) => {
          if (alive) setError(e.message);
        });
    void poll();
    const timer = setInterval(poll, 30000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [sourceId, page]);
  async function refresh() {
    await load();
    if (sourceId)
      setItems(
        await request(`/admin/imports/sources/${sourceId}?page=${page}`),
      );
  }
  async function action(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const chosen = data?.sources.find((s) => s.id === sourceId);
  const selectedAdapter = data?.adapters.find(
    (a) =>
      a.key === (form.adapter_override || form.platform) &&
      a.platform === form.platform,
  );
  return (
    <section className="imports-admin">
      <div className="section-heading">
        <div>
          <span className="eyebrow">CATÁLOGOS DE CORREDORAS</span>
          <h1>Importaciones</h1>
          <p>
            Una base por plataforma, con adaptadores específicos cuando una
            corredora lo necesite.
          </p>
        </div>
        <button
          className="button"
          onClick={() => {
            setEditing(null);
            setForm(empty);
          }}
        >
          Agregar corredora
        </button>
      </div>
      {!!error && (
        <div role="alert" className="notice error">
          {error}
        </div>
      )}
      {!!notice && (
        <div role="status" className="notice success">
          {notice}
        </div>
      )}
      {data && (
        <>
          <div className="stats-grid">
            <div className="stat-card">
              <strong>48 h</strong>
              <span>Entre revisiones correctas por propiedad</span>
            </div>
            <div className="stat-card">
              <strong>{data.global_concurrency}</strong>
              <span>Captura simultánea en todos los servidores</span>
            </div>
            <div className="stat-card">
              <strong>{data.worker_enabled ? "Encendido" : "Apagado"}</strong>
              <span>Procesador de cola</span>
              <button
                className="button outline"
                disabled={busy}
                onClick={() =>
                  void action(async () => {
                    if (!data.processor_revision)
                      await send("/admin/imports/lcdj/install", {});
                    const fresh = (await request("/admin/imports")) as Summary;
                    await send("/admin/imports/processor", {
                      enabled: !data.worker_enabled,
                      revision: fresh.processor_revision,
                    });
                    setNotice(
                      data.worker_enabled
                        ? "Procesador apagado. Las tareas conservan su programación."
                        : "Procesador encendido. Se procesarán las fuentes activas con actualización habilitada.",
                    );
                  })
                }
              >
                {data.worker_enabled
                  ? "Apagar procesador"
                  : "Encender procesador"}
              </button>
            </div>
            <div className="stat-card">
              <strong>
                {data.sources.reduce(
                  (n, s) => n + Number(s.properties_imported),
                  0,
                )}
              </strong>
              <span>Propiedades importadas</span>
            </div>
            <div className="stat-card">
              <strong>
                {data.sources.reduce(
                  (n, s) => n + Number(s.properties_published),
                  0,
                )}
              </strong>
              <span>Propiedades publicadas</span>
            </div>
            <div className="stat-card">
              <strong>
                {data.sources.reduce(
                  (n, s) =>
                    n +
                    Math.max(
                      0,
                      Number(s.properties_registered) -
                        Number(s.properties_imported),
                    ),
                  0,
                )}
              </strong>
              <span>Fichas aún sin importar</span>
            </div>
            <div className="stat-card">
              <strong>
                {data.sources.reduce(
                  (n, s) => n + Number(s.discovery_tasks),
                  0,
                )}
              </strong>
              <span>Tareas de descubrimiento (venta y arriendo)</span>
            </div>
          </div>
          <div className="panel-card">
            <h2>Plataformas</h2>
            <div className="form-grid">
              {data.platforms.map((p) => (
                <div key={p.key}>
                  <strong>{p.label}</strong>
                  <p>
                    {p.ready
                      ? "Adaptador disponible"
                      : "Pendiente de implementación y análisis"}
                  </p>
                </div>
              ))}
            </div>
            <p>
              Seleccionar Shopify identifica el tipo de fuente; no confirma la
              plataforma ni inicia una captura. Cada corredora debe analizarse y
              habilitarse por separado.
            </p>
            <p>
              Los adaptadores generales guardan datos para revisión. La Casa de
              Juana permite publicar una prueba y sincronizar exclusivamente sus
              anuncios importados.
            </p>
            {!data.sync_ready && (
              <button
                className="button outline"
                disabled={busy}
                onClick={() =>
                  void action(async () => {
                    await send("/admin/imports/lcdj/install", {});
                    setNotice(
                      "Tablas del adaptador instaladas. La programación automática no cambió.",
                    );
                  })
                }
              >
                Preparar tablas de La Casa de Juana
              </button>
            )}
            <small>
              Última señal del procesador:{" "}
              {data.runtime?.last_tick_at
                ? date(data.runtime.last_tick_at)
                : "Sin actividad registrada"}{" "}
              · Pausa global mínima: 10 segundos tras terminar una captura.
            </small>
          </div>
        </>
      )}
      {editing !== undefined && (
        <form
          className="panel-card"
          onSubmit={(e) => {
            e.preventDefault();
            void action(async () => {
              await send(
                editing
                  ? `/admin/imports/sources/${editing}`
                  : "/admin/imports/sources",
                form,
                editing ? "PATCH" : "POST",
              );
              setEditing(undefined);
              setNotice("Fuente guardada.");
            });
          }}
        >
          <h2>{editing ? "Editar corredora" : "Nueva corredora"}</h2>
          <div className="form-grid">
            <label>
              Nombre
              <input
                required
                maxLength={160}
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </label>
            <label>
              Dominio HTTPS
              <input
                type="url"
                required
                disabled={!!editing}
                value={form.origin}
                onChange={(e) => setForm({ ...form, origin: e.target.value })}
              />
            </label>
            <label>
              Plataforma
              <select
                value={form.platform}
                onChange={(e) =>
                  setForm({
                    ...form,
                    platform: e.target.value,
                    adapter_override: "",
                    status: form.status === "active" ? "paused" : form.status,
                  })
                }
              >
                {data?.platforms.map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Adaptación de esta corredora
              <select
                value={form.adapter_override}
                onChange={(e) =>
                  setForm({ ...form, adapter_override: e.target.value })
                }
              >
                <option value="">Usar adaptador de la plataforma</option>
                {data?.adapters
                  .filter(
                    (a) =>
                      a.platform === form.platform && a.key !== form.platform,
                  )
                  .map((a) => (
                    <option key={a.key} value={a.key}>
                      {a.label}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Estado
              <select
                value={form.status}
                onChange={(e) => setForm({ ...form, status: e.target.value })}
              >
                <option value="pending">Pendiente de análisis</option>
                <option value="paused">Pausada</option>
                <option value="active" disabled={!selectedAdapter}>
                  Activa
                </option>
              </select>
            </label>
            <label>
              Pausa mínima por corredora (segundos)
              <input
                type="number"
                min={10}
                max={3600}
                required
                value={form.min_gap_seconds}
                onChange={(e) =>
                  setForm({ ...form, min_gap_seconds: Number(e.target.value) })
                }
              />
            </label>
          </div>
          <label>
            Notas del análisis
            <textarea
              maxLength={6000}
              value={form.notes}
              onChange={(e) => setForm({ ...form, notes: e.target.value })}
            />
          </label>
          {form.status === "active" && (
            <label>
              <input
                type="checkbox"
                checked={form.reviewed}
                required
                onChange={(e) =>
                  setForm({ ...form, reviewed: e.target.checked })
                }
              />{" "}
              Revisé el acceso permitido, los límites y las pruebas de esta
              corredora.
            </label>
          )}
          <label>
            <input
              type="checkbox"
              checked={form.schedule_enabled}
              onChange={(e) =>
                setForm({ ...form, schedule_enabled: e.target.checked })
              }
            />{" "}
            Habilitar actualización automática cada 48 horas para esta fuente
            (requiere procesador encendido).
          </label>
          <p>
            {selectedAdapter
              ? "Adaptador implementado."
              : "Esta fuente no puede activarse hasta implementar y revisar su adaptador."}
          </p>
          <div className="upload-actions">
            <button className="button" disabled={busy}>
              Guardar fuente
            </button>
            <button
              className="button outline"
              type="button"
              disabled={busy}
              onClick={() => setEditing(undefined)}
            >
              Cancelar
            </button>
          </div>
        </form>
      )}
      <div className="panel-card">
        <div className="section-heading">
          <h2>Corredoras</h2>
          <button
            className="button outline"
            disabled={busy}
            onClick={() => void action(refresh)}
          >
            Actualizar estado
          </button>
        </div>
        {!data && !error && <p>Cargando fuentes…</p>}
        {data?.sources.length === 0 && (
          <p>Agrega la primera corredora para comenzar su análisis.</p>
        )}
        <div className="form-grid">
          {data?.sources.map((s) => (
            <article className="panel-card" key={s.id}>
              <h3>{s.name}</h3>
              {!!s.discovery_progress?.length && (
                <div className="panel-card">
                  <h4>Avance del recorrido · más recientes primero</h4>
                  <p>
                    Las propiedades encontradas se validan antes de publicarse.
                    El estado se actualiza cada 30 segundos.
                  </p>
                  {s.discovery_progress.map((p) => (
                    <div key={p.operation} style={{ marginBlock: "1rem" }}>
                      <strong>
                        {p.operation === "sale" ? "Venta" : "Arriendo"} ·{" "}
                        {p.order !== "newest"
                          ? "Preparando recorrido desde las más recientes"
                          : p.complete
                            ? "Recorrido completo"
                            : p.status === "paused" ||
                                s.status !== "active" ||
                                !s.schedule_enabled ||
                                !data.worker_enabled
                              ? "En pausa"
                              : p.status === "leased"
                                ? "Revisando página"
                                : "En curso"}
                      </strong>
                      <p>
                        {p.pages_reviewed}{" "}
                        {p.total_pages !== null ? `de ${p.total_pages} ` : ""}
                        páginas revisadas · {p.properties_seen} anuncios
                        revisados ·{" "}
                        <strong>
                          {p.properties_found} propiedades disponibles
                          encontradas
                        </strong>
                      </p>
                      {p.total_pages !== null && p.total_pages > 0 && (
                        <progress
                          aria-label={`Páginas revisadas de ${p.operation === "sale" ? "venta" : "arriendo"}`}
                          max={p.total_pages}
                          value={
                            p.complete
                              ? p.total_pages
                              : Math.min(p.pages_reviewed, p.total_pages)
                          }
                          style={{
                            width: "100%",
                            accentColor: "var(--primary, #005cff)",
                          }}
                        />
                      )}
                      {p.cycle_started && (
                        <small>
                          Inicio del recorrido: {date(p.cycle_started)} ·{" "}
                          {p.complete ? "Próximo recorrido" : "Próxima página"}:{" "}
                          {date(p.next_check_at)}
                        </small>
                      )}
                      {p.last_error && (
                        <p role="status">
                          {p.last_error} El avance anterior se conserva.
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )}
              <a href={s.origin} target="_blank" rel="noreferrer">
                {s.origin}
              </a>
              <p>
                {data.platforms.find((p) => p.key === s.platform)?.label} ·{" "}
                {
                  {
                    pending: "Pendiente de análisis",
                    paused: "Pausada",
                    active: "Activa",
                  }[s.status]
                }
              </p>
              <p>
                {Number(s.properties_imported)} importadas ·{" "}
                {Number(s.properties_published)} publicadas ·{" "}
                {Math.max(
                  0,
                  Number(s.properties_registered) -
                    Number(s.properties_imported),
                )}{" "}
                fichas aún sin importar
              </p>
              <p>
                {Number(s.discovery_tasks)} tareas de descubrimiento ·{" "}
                {Number(s.due || 0)} tareas pendientes de ejecutar ·{" "}
                {Number(s.leased || 0)} en revisión
              </p>
              <p>
                Próxima revisión:{" "}
                {s.next_check_at
                  ? date(s.next_check_at)
                  : "Sin fichas programadas"}
              </p>
              <p>
                Última correcta:{" "}
                {s.last_success_at ? date(s.last_success_at) : "Sin capturas"}
              </p>
              <small>
                Pausa mínima: {s.min_gap_seconds} s. Máximo teórico por fuente:{" "}
                {s.capacity_48h} fichas/48 h; la pausa global, duración y otras
                fuentes reducen esta capacidad.
              </small>
              {Number(s.properties_registered) > s.capacity_48h && (
                <p role="alert">
                  La cantidad de fichas supera la capacidad de esta fuente. Debe
                  ajustarse antes de habilitarla.
                </p>
              )}
              <p>
                {s.adapter_ready
                  ? "Adaptador listo"
                  : "No captura: adaptador pendiente"}
              </p>
              <div className="upload-actions">
                <button
                  className="button outline"
                  onClick={() => {
                    setEditing(s.id);
                    setForm({
                      ...empty,
                      ...s,
                      adapter_override: s.adapter_override || "",
                      reviewed: false,
                    });
                  }}
                >
                  Editar
                </button>
                <button
                  className="button"
                  onClick={() => {
                    setSourceId(s.id);
                    setPage(1);
                    setItems(null);
                    setUrl(s.origin + "/");
                  }}
                >
                  Ver programación
                </button>
              </div>
            </article>
          ))}
        </div>
      </div>
      {chosen && (
        <div className="panel-card">
          <h2>Programación · {chosen.name}</h2>
          {chosen.adapter_override === "lcdj-wordpress-v1" && (
            <div className="panel-card">
              <h3>Prueba con publicación inmediata</h3>
              <p>
                Actualización automática:{" "}
                {chosen.schedule_enabled ? "habilitada" : "apagada"}. La prueba
                no cambia esta opción. Solo publica fichas disponibles y
                completas; las demás se omiten o despublican si ya fueron
                importadas.
              </p>
              <label>
                Entre 1 y 5 identificadores, separados por comas
                <input
                  placeholder="sale:187366, sale:186438"
                  value={trialIds}
                  onChange={(e) => setTrialIds(e.target.value)}
                />
              </label>
              <button
                className="button"
                disabled={
                  busy ||
                  !data?.sync_ready ||
                  chosen.status !== "active" ||
                  !trialIds.trim()
                }
                onClick={() =>
                  void action(async () => {
                    await send(`/admin/imports/sources/${chosen.id}/trial`, {
                      ids: trialIds
                        .split(",")
                        .map((x) => x.trim())
                        .filter(Boolean),
                    });
                    setNotice(
                      "Prueba en cola. Las fichas disponibles se publicarán. Usa Actualizar estado para ver el resultado.",
                    );
                  })
                }
              >
                Importar y publicar estas fichas
              </button>
              <button
                className="button outline"
                disabled={busy || !data?.sync_ready}
                onClick={() =>
                  void action(async () => {
                    await send(
                      `/admin/imports/sources/${chosen.id}/discovery`,
                      {},
                    );
                    setNotice(
                      "Descubrimiento de venta y arriendo registrado. Solo correrá cuando se habilite la actualización automática.",
                    );
                  })
                }
              >
                Preparar detección de propiedades nuevas
              </button>
            </div>
          )}
          <p>
            Las fichas nuevas reciben una hora distribuida dentro de las
            próximas 48 horas. Tras una revisión correcta, se reprograman 48
            horas después. Los errores usan reintentos con espera progresiva.
          </p>
          {chosen.status !== "active" && (
            <div className="notice">
              Fuente detenida: puedes preparar fichas, pero no se ejecutarán
              capturas.
            </div>
          )}
          <form
            className="form-grid"
            onSubmit={(e) => {
              e.preventDefault();
              void action(async () => {
                await send(`/admin/imports/sources/${sourceId}/items`, {
                  external_id: externalId,
                  url,
                });
                setExternalId("");
                setNotice("Ficha registrada sin iniciar captura.");
              });
            }}
          >
            <label>
              Identificador de la ficha en origen
              <input
                required
                maxLength={180}
                value={externalId}
                onChange={(e) => setExternalId(e.target.value)}
              />
            </label>
            <label>
              URL de la propiedad
              <input
                type="url"
                required
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
            <button className="button" disabled={busy}>
              Registrar ficha
            </button>
          </form>
          <p>
            {items?.total ?? 0} tareas programadas (fichas y descubrimiento) ·
            horas mostradas en Chile · actualización del estado cada 30 segundos
          </p>
          {items?.items.map((i) => (
            <div className="panel-card" key={i.id}>
              <strong>
                {i.external_id === "discover:sale"
                  ? "Descubrir propiedades en venta"
                  : i.external_id === "discover:rent"
                    ? "Descubrir propiedades en arriendo"
                    : i.external_id}
              </strong>
              {i.slug && (
                <p>
                  <a
                    href={"/propiedades/" + i.slug}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Ver en nuestro portal · {i.publication_status}
                  </a>
                </p>
              )}
              <p>
                <a href={i.url} target="_blank" rel="noreferrer">
                  Ver ficha original
                </a>
              </p>
              <p>
                {
                  {
                    queued: "Programada",
                    leased: "En revisión",
                    paused: "Pausada",
                  }[i.status]
                }{" "}
                · {date(i.next_check_at)}
              </p>
              <p>
                Última correcta:{" "}
                {i.last_success_at ? date(i.last_success_at) : "Pendiente"} ·
                Errores consecutivos: {i.failures}
              </p>
              {i.last_error && <p>{i.last_error}</p>}
              <button
                className="button outline"
                disabled={busy || i.status === "leased"}
                onClick={() =>
                  void action(async () => {
                    await send(
                      "/admin/imports/items/" + i.id,
                      { status: i.status === "paused" ? "queued" : "paused" },
                      "PATCH",
                    );
                  })
                }
              >
                {i.status === "paused"
                  ? "Reanudar programación"
                  : "Pausar ficha"}
              </button>
            </div>
          ))}
          <div className="upload-actions">
            <button
              disabled={busy || page === 1}
              onClick={() => setPage((p) => p - 1)}
            >
              Anterior
            </button>
            <span>Página {page}</span>
            <button
              disabled={busy || page * 30 >= (items?.total || 0)}
              onClick={() => setPage((p) => p + 1)}
            >
              Siguiente
            </button>
          </div>
          <h3>Últimas ejecuciones</h3>
          {items?.runs.length === 0 && (
            <p>Sin ejecuciones. Registrar una ficha no inicia scraping.</p>
          )}
          {items?.runs.map((r) => (
            <p key={r.id}>
              {date(r.finished_at)} · {r.outcome} · {r.message}
            </p>
          ))}
        </div>
      )}
    </section>
  );
}
