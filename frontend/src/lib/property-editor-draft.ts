export const editorFields = [
  "title",
  "type_id",
  "operation_type",
  "summary",
  "description",
  "region_id",
  "commune_id",
  "neighborhood",
  "address",
  "latitude",
  "longitude",
  "show_exact_address",
  "price_amount",
  "price_unit",
  "built_area",
  "usable_area",
  "land_area",
  "bedrooms",
  "bathrooms",
  "parking",
  "storage_rooms",
  "construction_year",
  "floors",
  "floor_number",
  "condition_type",
  "common_expenses",
  "contributions",
  "expense_unit",
  "contributions_period",
  "advertiser_id",
] as const;
export type DraftPayload = {
  form: Record<string, string | number | boolean | null>;
  images: { id: string; name?: string; url?: string }[];
  amenities: string[];
};
export type EditorDraft = {
  id: string;
  revision: number;
  property_id?: string | null;
  discarded?: boolean;
  updated_at: string;
  payload: DraftPayload;
};
export type LocalEditorDraft = EditorDraft & {
  version: 1;
  owner: string;
  dirty: boolean;
};
export function editorPayload(
  form: Record<string, unknown>,
  images: DraftPayload["images"],
  amenities: string[],
): DraftPayload {
  return {
    form: Object.fromEntries(
      editorFields
        .filter(
          (key) =>
            form[key] !== undefined &&
            (form[key] === null ||
              ["string", "number", "boolean"].includes(typeof form[key])),
        )
        .map((key) => [key, form[key]]),
    ) as DraftPayload["form"],
    images: images.map(({ id, name, url }) => ({ id, name, url })),
    amenities: [...amenities],
  };
}
export function hasEditorContent(payload: DraftPayload) {
  const defaults: Record<string, unknown> = {
    type_id: "house",
    operation_type: "sale",
    price_unit: "CLP",
    expense_unit: "CLP",
    contributions_period: "quarterly",
    condition_type: "unknown",
    show_exact_address: false,
  };
  return (
    payload.images.length > 0 ||
    payload.amenities.length > 0 ||
    Object.entries(payload.form).some(
      ([key, value]) =>
        value !== "" && value !== null && value !== defaults[key],
    )
  );
}
export function readEditorDraft(
  raw: string | null,
  owner: string,
): LocalEditorDraft | null {
  try {
    const draft = JSON.parse(raw || "null") as LocalEditorDraft | null;
    if (
      !draft ||
      draft.version !== 1 ||
      draft.owner !== owner ||
      !/^[a-f0-9-]{36}$/i.test(draft.id) ||
      !Number.isSafeInteger(draft.revision) ||
      !draft.payload?.form ||
      !Array.isArray(draft.payload.images) ||
      !Array.isArray(draft.payload.amenities)
    )
      return null;
    return {
      ...draft,
      payload: editorPayload(
        draft.payload.form,
        draft.payload.images,
        draft.payload.amenities,
      ),
    };
  } catch {
    return null;
  }
}
