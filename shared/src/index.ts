export * from './types';
/** Google's public id for Cotiza's sign-in: "Cotiza sign-in" in the office account's Google Cloud project. */
export const GOOGLE_SIGN_IN_CLIENT_ID = '746817074275-bp7fh27gdr0rua8h5n3opj8s78gqvi01.apps.googleusercontent.com';
export {
  MEDIA_THUMBNAIL_PREFIX,
  MEDIA_THUMBNAIL_ROUTE,
  MEDIA_PUBLIC_MOUNT,
  PUBLIC_MEDIA_ROUTE_PREFIXES,
  buildMediaThumbnailPath,
  storageKeyFromThumbnailPath,
  resolveMediaUrl,
} from './media-urls.js';
export { CONTENT_TYPE_LABELS, classifyContentType, extractHashtags } from './instagram-utils';
export {
  buildJobberCustomerText,
  buildRequestBodyText,
  parseStructuredNotesFromRequestBody,
  splitEmailContextFromCustomerText,
  parseEmailMessages,
  resolveJobberRequestFields,
  extractCustomerEmailFromRequestBody,
  isBoilerplateJobberNote,
  isAbsentStoredValue,
  isPlaceholderJobberClientName,
} from './jobber-request-text.js';
export type { ParsedEmailMessage, JobberRequestDisplayFields } from './jobber-request-text.js';
