"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  EditorDraft,
  DraftPayload,
  LocalEditorDraft,
  hasEditorContent,
  readEditorDraft,
} from "@/lib/property-editor-draft";
import { EstateApiError, request, send } from "@/lib/estate-api";
type Recovery = { local: LocalEditorDraft | null; server: EditorDraft | null };
export function usePropertyEditorDraft({
  owner,
  enabled,
  payload,
  restore,
}: {
  owner: string;
  enabled: boolean;
  payload: DraftPayload;
  restore: (payload: DraftPayload) => void;
}) {
  const key = `proppix:property-editor:${owner}`;
  const [ready, setReady] = useState(!enabled),
    [recovery, setRecovery] = useState<Recovery | null>(null);
  const [message, setMessage] = useState("Preparando el guardado automático…"),
    [problem, setProblem] = useState("");
  const [saving, setSaving] = useState(false),
    [updatedAt, setUpdatedAt] = useState("");
  const state = useRef<{
    id: string;
    revision: number;
    payload: DraftPayload;
    ack: string;
    stopped: boolean;
    completed: boolean;
  } | null>(null);
  const inFlight = useRef<Promise<void> | null>(null);
  const live = useRef(false),
    localAvailable = useRef(true);
  const payloadText = JSON.stringify(payload);
  const writeLocal = useCallback(() => {
    const current = state.current;
    if (
      !current ||
      current.completed ||
      (!hasEditorContent(current.payload) && current.revision === 0)
    )
      return;
    try {
      const saved = JSON.stringify({
        version: 1,
        owner,
        id: current.id,
        revision: current.revision,
        payload: current.payload,
        updated_at: new Date().toISOString(),
        dirty: JSON.stringify(current.payload) !== current.ack,
      } satisfies LocalEditorDraft);
      sessionStorage.setItem(key, saved);
      if (!current.stopped) localStorage.setItem(key, saved);
      localAvailable.current = true;
    } catch {
      localAvailable.current = false;
    }
  }, [key, owner]);
  const sync = useCallback(async () => {
    if (inFlight.current) {
      await inFlight.current;
    }
    const current = state.current;
    if (
      !current ||
      current.completed ||
      current.stopped ||
      (!hasEditorContent(current.payload) && current.revision === 0)
    )
      return;
    const work = async () => {
      if (live.current) {
        setSaving(true);
        setProblem("");
      }
      try {
        while (
          !current.completed &&
          !current.stopped &&
          JSON.stringify(current.payload) !== current.ack
        ) {
          const sent = JSON.stringify(current.payload);
          const result = (await request(
            `/manage/property-drafts/${current.id}`,
            {
              method: "PUT",
              body: JSON.stringify({
                revision: current.revision,
                payload: JSON.parse(sent),
              }),
              signal: AbortSignal.timeout(15000),
            },
          )) as EditorDraft;
          current.revision = result.revision;
          current.ack = sent;
          if (live.current) writeLocal();
          if (live.current) {
            setUpdatedAt(result.updated_at);
            setMessage("Borrador guardado en tu cuenta");
          }
        }
      } catch (e) {
        if (e instanceof EstateApiError && e.status === 409)
          current.stopped = true;
        if (live.current) {
          setMessage(
            localAvailable.current
              ? "Copia guardada en este navegador"
              : "No se pudo confirmar el guardado",
          );
          setProblem(
            e instanceof EstateApiError && e.status === 409
              ? "El borrador cambió en otra pestaña o dispositivo. Revisa la versión guardada antes de continuar."
              : localAvailable.current
                ? "No pudimos sincronizar con el servidor. Tu copia de este navegador se conserva; reintentaremos al recuperar la conexión."
                : "No pudimos guardar en el navegador ni en el servidor. Mantén esta página abierta y reintenta.",
          );
        }
        throw e;
      } finally {
        if (live.current) setSaving(false);
      }
    };
    const promise = work();
    inFlight.current = promise;
    try {
      await promise;
    } finally {
      if (inFlight.current === promise) inFlight.current = null;
    }
  }, [writeLocal]);
  useEffect(() => {
    if (!enabled) return;
    live.current = true;
    let active = true;
    async function init() {
      let local: LocalEditorDraft | null = null,
        server: EditorDraft | null = null;
      try {
        local =
          readEditorDraft(sessionStorage.getItem(key), owner) ||
          readEditorDraft(localStorage.getItem(key), owner);
      } catch {
        localAvailable.current = false;
      }
      try {
        if (local) {
          try {
            server = (await request(`/manage/property-drafts/${local.id}`, {
              signal: AbortSignal.timeout(10000),
            })) as EditorDraft;
          } catch (e) {
            if (!(e instanceof EstateApiError && e.status === 404)) throw e;
          }
        }
        if (!server) {
          const result = (await request("/manage/property-drafts/current", {
            signal: AbortSignal.timeout(10000),
          })) as { draft: EditorDraft | null };
          server = result.draft || null;
        }
      } catch {
        if (active)
          setProblem(
            "El servidor no está disponible. Puedes continuar con la copia guardada en este navegador.",
          );
      }
      if (!active) return;
      if (server?.discarded) {
        local = null;
        server = null;
        try {
          localStorage.removeItem(key);
        } catch {}
      }
      if ((local && hasEditorContent(local.payload)) || server) {
        setRecovery({ local, server });
        setMessage("Tienes un borrador para recuperar");
        return;
      }
      state.current = {
        id: crypto.randomUUID(),
        revision: 0,
        payload: { form: {}, images: [], amenities: [] },
        ack: "",
        stopped: false,
        completed: false,
      };
      setMessage("Guardado automático activado");
      setReady(true);
    }
    void init();
    const flushLocal = () => writeLocal();
    const warnUnstored = (event: BeforeUnloadEvent) => {
      writeLocal();
      const current = state.current;
      if (
        current &&
        !current.completed &&
        !localAvailable.current &&
        hasEditorContent(current.payload) &&
        JSON.stringify(current.payload) !== current.ack
      ) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const reconnect = () => {
      if (state.current && !state.current.stopped) void sync().catch(() => {});
    };
    const otherTab = (event: StorageEvent) => {
      if (event.key !== key || !state.current || state.current.completed)
        return;
      // Keep this tab's text in memory; never silently overwrite another editor.
      state.current.stopped = true;
      writeLocal();
      setReady(false);
      setProblem(
        "Otra pestaña modificó el borrador. Revisa la versión guardada antes de continuar.",
      );
    };
    window.addEventListener("pagehide", flushLocal);
    window.addEventListener("beforeunload", warnUnstored);
    window.addEventListener("online", reconnect);
    window.addEventListener("storage", otherTab);
    return () => {
      active = false;
      live.current = false;
      writeLocal();
      window.removeEventListener("pagehide", flushLocal);
      window.removeEventListener("beforeunload", warnUnstored);
      window.removeEventListener("online", reconnect);
      window.removeEventListener("storage", otherTab);
    };
  }, [enabled, key, owner, sync, writeLocal]);
  useEffect(() => {
    if (
      !enabled ||
      !ready ||
      recovery ||
      !state.current ||
      state.current.completed ||
      state.current.stopped
    )
      return;
    state.current.payload = JSON.parse(payloadText) as DraftPayload;
    if (
      !hasEditorContent(state.current.payload) &&
      state.current.revision === 0
    )
      return;
    writeLocal();
    if (JSON.stringify(state.current.payload) === state.current.ack) return;
    setMessage(
      localAvailable.current
        ? "Copia guardada en este navegador"
        : "Cambios pendientes de guardar",
    );
    const timer = setTimeout(() => void sync().catch(() => {}), 1500);
    return () => clearTimeout(timer);
  }, [enabled, ready, recovery, payloadText, sync, writeLocal]);
  async function recover(source: "local" | "server") {
    const selected = recovery?.[source];
    if (!selected || selected.property_id) return;
    const revision =
      recovery?.server?.id === selected.id
        ? recovery.server.revision
        : selected.revision;
    state.current = {
      id: selected.id,
      revision,
      payload: selected.payload,
      ack: source === "server" ? JSON.stringify(selected.payload) : "",
      stopped: false,
      completed: false,
    };
    restore(selected.payload);
    setRecovery(null);
    setProblem("");
    setMessage("Recuperamos tu borrador");
    setUpdatedAt(selected.updated_at);
    setReady(true);
  }
  async function startNew() {
    setProblem("");
    try {
      const drafts = new Map<string, EditorDraft>();
      if (recovery?.local) drafts.set(recovery.local.id, recovery.local);
      if (recovery?.server) drafts.set(recovery.server.id, recovery.server);
      for (const draft of drafts.values())
        if (!draft.property_id) {
          try {
            await send(
              `/manage/property-drafts/${draft.id}`,
              { revision: draft.revision },
              "DELETE",
            );
          } catch (e) {
            if (!(e instanceof EstateApiError && e.status === 404)) throw e;
          }
        }
      try {
        localStorage.removeItem(key);
        sessionStorage.removeItem(key);
      } catch {}
      state.current = {
        id: crypto.randomUUID(),
        revision: 0,
        payload: { form: {}, images: [], amenities: [] },
        ack: "",
        stopped: false,
        completed: false,
      };
      restore({ form: {}, images: [], amenities: [] });
      setRecovery(null);
      setReady(true);
      setMessage("Guardado automático activado");
    } catch (e) {
      setProblem(
        e instanceof Error ? e.message : "No se pudo descartar el borrador.",
      );
    }
  }
  async function reviewSaved() {
    const current = state.current;
    if (!current) return;
    try {
      const server = (await request(
        `/manage/property-drafts/${current.id}`,
      )) as EditorDraft;
      setRecovery({
        local: {
          ...current,
          version: 1,
          owner,
          updated_at: new Date().toISOString(),
          dirty: true,
        },
        server,
      });
      setReady(false);
    } catch (e) {
      setProblem(
        e instanceof Error ? e.message : "No se pudo recuperar el borrador.",
      );
    }
  }
  async function flush(latest: DraftPayload) {
    if (!enabled) return {};
    const current = state.current;
    if (!current || recovery)
      throw Error("Recupera tu borrador antes de guardar.");
    if (current.stopped)
      throw Error(
        "El borrador cambió. Revisa la versión guardada antes de continuar.",
      );
    current.payload = latest;
    writeLocal();
    await sync();
    return {
      editor_draft_id: current.id,
      editor_draft_revision: current.revision,
    };
  }
  function complete() {
    if (state.current) state.current.completed = true;
    try {
      localStorage.removeItem(key);
      sessionStorage.removeItem(key);
    } catch {}
  }
  return {
    ready,
    recovery,
    message,
    problem,
    saving,
    updatedAt,
    recover,
    startNew,
    reviewSaved,
    flush,
    complete,
    retry: () => sync().catch(() => {}),
  };
}
