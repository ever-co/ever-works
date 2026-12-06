/**
 * A Work's description, as the API takes it (`CreateWorkDto` /
 * `UpdateWorkDto`): required, at most 500 characters, and kept on ONE line
 * (`sanitizeDescription` removes line breaks). The forms edit it with
 * `MarkdownField variant="inline"`: inline formatting only, which the Work
 * page renders and which survives that sanitizing.
 */
export const WORK_DESCRIPTION_MAX_LENGTH = 500;
