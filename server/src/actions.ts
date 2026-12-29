/** The only database functions a browser may ask for, with their inputs in order. The database still checks who is asking. */
export const actions: Record<string, string[]> = {
  create_batch: ["course", "name", "language", "sessions"],
  move_session: ["session", "starts_at", "ends_at"],
  open_batch: ["batch"],
  set_course_price: ["course", "paise"],
  set_batch_price: ["batch", "paise"],
  cancel_batch: ["batch", "reason"],
  record_attendance: ["seat", "session", "minutes", "reason"],
  decide_letter: ["seat", "send", "reason"],
  request_refund: ["seat", "reason"],
  open_refund_for_review: ["payment"],
  decide_refund: ["refund", "approve", "amount", "reason"],
  update_my_details: ["name", "phone", "zoom_email", "stage"],
};
