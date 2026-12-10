// A note needs a title that is not blank.
export const code = "TITLE_REQUIRED";

/** "title is required" when the title is missing, not a string or only whitespace; else null. */
export function check(note) {
  return typeof note?.title === "string" && note.title.trim() !== "" ? null : "title is required";
}
