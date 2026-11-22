"use client";
import Link from "next/link";
import {
  CloudCheck,
  CloudUpload,
  FileText,
  RotateCcw,
  AlertCircle,
} from "lucide-react";
import { date } from "@/lib/estate-api";
import { usePropertyEditorDraft } from "./usePropertyEditorDraft";
import styles from "./PropertyDraftStatus.module.css";
export function PropertyDraftStatus({
  draft,
  root,
}: {
  draft: ReturnType<typeof usePropertyEditorDraft>;
  root: string;
}) {
  const existing =
    draft.recovery?.server?.property_id || draft.recovery?.local?.property_id;
  return (
    <section
      className={styles.banner}
      aria-label="Guardado automático del borrador"
    >
      <div className={styles.heading}>
        {draft.recovery ? (
          <RotateCcw size={22} />
        ) : draft.saving ? (
          <CloudUpload size={22} />
        ) : (
          <CloudCheck size={22} />
        )}
        <div>
          <strong>
            {draft.recovery
              ? "Continúa donde lo dejaste"
              : draft.saving
                ? "Guardando tu borrador…"
                : draft.message}
          </strong>
          <p>
            {draft.recovery
              ? existing
                ? "Esta propiedad ya se guardó. Puedes continuar editándola sin crear un duplicado."
                : "Encontramos información que escribiste antes. Recupera el borrador o descártalo para comenzar de nuevo."
              : "Se guardan tus datos, características y fotografías que ya terminaste de cargar. El borrador no se publica ni ocupa una propiedad de tu plan."}
          </p>
          {draft.updatedAt && !draft.recovery && (
            <small>Última sincronización: {date(draft.updatedAt)}</small>
          )}
        </div>
      </div>
      {draft.problem && (
        <p className={styles.problem} role="status">
          <AlertCircle size={17} />
          {draft.problem}
        </p>
      )}
      {draft.recovery ? (
        <div className={styles.actions}>
          {existing ? (
            <Link href={`${root}/propiedades/${existing}/editar`}>
              Continuar editando la propiedad
            </Link>
          ) : (
            <>
              {draft.recovery.local && (
                <button
                  type="button"
                  onClick={() => void draft.recover("local")}
                >
                  <FileText size={15} />
                  Recuperar copia de este navegador
                </button>
              )}
              {draft.recovery.server && (
                <button
                  type="button"
                  onClick={() => void draft.recover("server")}
                >
                  <CloudCheck size={15} />
                  Recuperar borrador de mi cuenta
                </button>
              )}
            </>
          )}
          <button
            type="button"
            className={styles.discard}
            onClick={() => void draft.startNew()}
          >
            {existing
              ? "Crear otra propiedad"
              : "Descartar borrador y empezar de nuevo"}
          </button>
        </div>
      ) : draft.problem ? (
        <div className={styles.actions}>
          <button type="button" onClick={() => void draft.retry()}>
            Reintentar sincronización
          </button>
          <button type="button" onClick={() => void draft.reviewSaved()}>
            Revisar versión guardada
          </button>
        </div>
      ) : null}
    </section>
  );
}
