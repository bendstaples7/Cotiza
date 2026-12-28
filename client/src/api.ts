import type {
  User, ErrorResponse, MediaItem, GeneratedImage, ImageStyle,
  ContentTypeTemplate, ContentSuggestion, Post, GeneratedContent,
  ChannelConnection, PublishResult, ContentType, UserSettings,
  ActivityLogEntry, AdvisorMode, ContentIdea, QuoteDraft,
  ProductCatalogEntry, QuoteTemplate, QuoteDraftUpdate, ActionItem,
  JobberCustomerRequest, JobberReadMeta, SimilarQuote, JobberRequestFormData,
  Rule, RuleGroup, RuleGroupWithRules, SystemsStatusResponse,
  RuleCondition, RuleAction, TriggerMode,
  ManualRequest, CreateManualRequestPayload,
  ProductivityRate, UpdateProductivityRatePayload,
  DeathclockState,
} from 'shared';
import { resolveMediaUrl, buildMediaThumbnailPath } from 'shared';

export { resolveMediaUrl } from 'shared';

/** A manual request row returned by the list endpoint with deathclock enrichment. */
export interface ManualRequestWithDeathclock extends ManualRequest {
  ageSeconds: number;
  quoteSentAt: string | null;
  deathclock: DeathclockState;
  jobberRequestId: string | null;
  requestTitle?: string | null;
  requestBodyText?: string;
  noteHighlights?: Array<{ label: string; message: string }>;
}

const TOKEN_KEY = 'session_token';

export const API_BASE = import.meta.env.PROD
  ? (import.meta.env.VITE_API_URL || 'https://social-media-cross-poster.chicago-reno.workers.dev')
  : '';

// Global error listener for toast notifications
type ErrorListener = (error: ErrorResponse) => void;
let globalErrorListener: ErrorListener | null = null;

export function setGlobalErrorListener(listener: ErrorListener | null): void {
  globalErrorListener = listener;
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken(): void {
  localStorage.removeItem(TOKEN_KEY);
}

function authHeaders(): Record<string, string> {
  const token = getToken();
  return token ? { Authorization: 'Bearer ' + token } : {};
}

async function parseErrorBody(res: Response): Promise<ErrorResponse> {
  const body = await res.json().catch(() => null);
  if (body && 'severity' in body) {
    return body as ErrorResponse;
  }
  const msg = (body && typeof body.error === 'string') ? body.error : 'Request failed (' + res.status + ')';
  return { severity: 'error', component: 'API', operation: '', message: msg, actions: [] } satisfies ErrorResponse;
}

async function handleResponse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    throw await parseErrorBody(res);
  }
  return res.json();
}

// OPT-IN TOAST: Used only for explicit user-initiated actions.
async function handleResponseWithToast<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const error = await parseErrorBody(res);
    globalErrorListener?.(error);
    throw error;
  }
  return res.json();
}

export async function login(credential: string): Promise<{ user: User; token: string }> {
  const res = await fetch(API_BASE + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ credential }),
  });
  return handleResponseWithToast(res);
}

export async function verifySession(): Promise<{ valid: boolean; user?: User }> {
  const res = await fetch(API_BASE + '/api/auth/verify', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  if (res.status === 401) return { valid: false };
  return handleResponse(res);
}

export async function logout(): Promise<void> {
  await fetch(API_BASE + '/api/auth/logout', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  clearToken();
}

// ── Systems Status ──

export async function fetchSystemsStatus(): Promise<SystemsStatusResponse> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetch(API_BASE + '/api/systems/status', {
      headers: { ...authHeaders() },
      signal: controller.signal,
    });
    return handleResponse(res);
  } finally {
    clearTimeout(timeout);
  }
}

export async function triggerCookieRefresh(): Promise<{ triggered: boolean; message?: string; error?: string }> {
  const res = await fetch(API_BASE + '/api/jobber-auth/trigger-cookie-refresh', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

/** Start Jobber sign-in. The session stays in the Authorization header. */
export async function startJobberAuthorization(): Promise<{ authorizationUrl: string }> {
  const res = await fetch(API_BASE + '/api/jobber-auth/authorize', {
    headers: { ...authHeaders(), Accept: 'application/json' },
  });
  return handleResponse(res);
}

export async function saveJobberSessionCookies(cookies: string): Promise<{ saved: boolean }> {
  const res = await fetch(API_BASE + '/api/jobber-auth/set-cookies', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ cookies }),
  });
  return handleResponse(res);
}

export interface AssistantTokenSummary {
  id: string;
  label: string;
  kind: string;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
}

export function opsAssistantMcpUrl(): string {
  const base = API_BASE || (typeof window !== 'undefined' ? window.location.origin : '');
  return `${base.replace(/\/$/, '')}/mcp`;
}

export async function listAssistantTokens(): Promise<{ tokens: AssistantTokenSummary[] }> {
  const res = await fetch(API_BASE + '/api/assistant/tokens', {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

export async function mintAssistantToken(label: string): Promise<{ id: string; token: string; expiresAt: string; scope: string }> {
  const res = await fetch(API_BASE + '/api/assistant/tokens', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ label }),
  });
  return handleResponse(res);
}

export async function revokeAssistantToken(tokenId: string): Promise<{ revoked: boolean }> {
  const res = await fetch(API_BASE + '/api/assistant/tokens/' + encodeURIComponent(tokenId), {
    method: 'DELETE',
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

// ── Media Library ──

export async function listMedia(page = 1, limit = 20): Promise<{ items: MediaItem[]; page: number; limit: number }> {
  const res = await fetch(API_BASE + '/api/media?page=' + page + '&limit=' + limit, {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

export async function uploadMedia(file: File): Promise<MediaItem> {
  const res = await fetch(API_BASE + '/api/media/upload', {
    method: 'POST',
    headers: {
      ...authHeaders(),
      'Content-Type': file.type,
      'X-Filename': file.name,
    },
    body: file,
  });
  return handleResponseWithToast(res);
}

export async function generateImages(description: string, style?: ImageStyle, count?: number, topic?: string): Promise<{ images: GeneratedImage[]; mediaItems?: MediaItem[] }> {
  // Enqueue the generation job
  const enqueueRes = await fetch(API_BASE + '/api/media/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ description, style, count, topic }),
  });
  const { jobId } = await handleResponseWithToast<{ jobId: string }>(enqueueRes);

  // Poll for completion
  const POLL_INTERVAL = 2000;
  const MAX_POLLS = 90; // 3 minutes max
  for (let i = 0; i < MAX_POLLS; i++) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL));
    const statusRes = await fetch(API_BASE + '/api/media/generate-status/' + jobId, {
      headers: { ...authHeaders() },
    });
    const status = await handleResponse<{
      jobId: string;
      status: string;
      error?: string;
      mediaItem?: MediaItem;
    }>(statusRes);

    if (status.status === 'completed' && status.mediaItem) {
      // Build a GeneratedImage for backward compat, but also return the saved MediaItem
      const img: GeneratedImage = {
        url: resolveMediaUrl(
          status.mediaItem.thumbnailUrl || buildMediaThumbnailPath(status.mediaItem.storageKey),
        ),
        format: status.mediaItem.mimeType === 'image/png' ? 'png' : 'jpeg',
        width: status.mediaItem.width ?? 1024,
        height: status.mediaItem.height ?? 1024,
        description: status.mediaItem.aiDescription || description || topic || '',
      };
      return { images: [img], mediaItems: [status.mediaItem] };
    }

    if (status.status === 'failed') {
      const error: ErrorResponse = {
        severity: 'error',
        component: 'ImageGenerator',
        operation: 'generate',
        message: status.error || 'Image generation failed.',
        actions: ['Try again'],
      };
      globalErrorListener?.(error);
      throw error;
    }
  }

  // Timed out
  const error: ErrorResponse = {
    severity: 'error',
    component: 'ImageGenerator',
    operation: 'generate',
    message: 'Image generation timed out. Please try again.',
    actions: ['Try again'],
  };
  globalErrorListener?.(error);
  throw error;
}

export async function saveGeneratedImage(image: GeneratedImage): Promise<MediaItem> {
  const res = await fetch(API_BASE + '/api/media/temp/save-generated', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(image),
  });
  return handleResponseWithToast(res);
}

export async function deleteMedia(id: string): Promise<void> {
  const res = await fetch(API_BASE + '/api/media/' + id, {
    method: 'DELETE',
    headers: { ...authHeaders() },
  });
  await handleResponseWithToast(res);
}

// ── Content Types & Advisor ──

export async function fetchContentTypes(): Promise<{ contentTypes: ContentTypeTemplate[] }> {
  const res = await fetch(API_BASE + '/api/content-types', {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

// ── Channels ──

export async function fetchChannels(signal?: AbortSignal): Promise<{ channels: ChannelConnection[] }> {
  const res = await fetch(API_BASE + '/api/channels', {
    headers: { ...authHeaders() },
    signal,
  });
  return handleResponse(res);
}

// ── Posts ──

export async function fetchPost(id: string): Promise<Post> {
  const res = await fetch(API_BASE + '/api/posts/' + id, {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

export async function fetchPosts(signal?: AbortSignal): Promise<{ posts: Post[]; page: number; limit: number }> {
  const res = await fetch(API_BASE + '/api/posts', {
    headers: { ...authHeaders() },
    signal,
  });
  return handleResponse(res);
}

export async function createPost(data: {
  channelConnectionId: string;
  contentType: ContentType;
  caption: string;
  hashtags: string[];
  templateFields?: Record<string, string>;
  mediaItemIds?: string[];
}): Promise<Post> {
  const res = await fetch(API_BASE + '/api/posts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(data),
  });
  return handleResponseWithToast(res);
}

export async function updatePost(id: string, data: {
  caption?: string;
  hashtags?: string[];
  contentType?: ContentType;
  channelConnectionId?: string;
  templateFields?: Record<string, string>;
  mediaItemIds?: string[];
}): Promise<Post> {
  const res = await fetch(API_BASE + '/api/posts/' + id, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(data),
  });
  return handleResponseWithToast(res);
}

export async function generateContent(postId: string, data?: {
  context?: string;
  templateFields?: Record<string, string>;
}): Promise<GeneratedContent> {
  const res = await fetch(API_BASE + '/api/posts/' + postId + '/generate-content', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(data ?? {}),
  });
  return handleResponseWithToast(res);
}

export async function approvePost(id: string): Promise<{ success: boolean }> {
  const res = await fetch(API_BASE + '/api/posts/' + id + '/approve', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

export async function publishPost(id: string): Promise<PublishResult> {
  const res = await fetch(API_BASE + '/api/posts/' + id + '/publish', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

// ── Quick-Post Workflow ──

export interface QuickStartResponse {
  suggestion: ContentSuggestion | null;
  mediaThumbnails: MediaItem[];
  defaults: {
    contentType: ContentType | null;
    hashtagCount: number;
    instagramFormat: {
      recommendedDimensions: {
        square: { width: number; height: number };
        portrait: { width: number; height: number };
        landscape: { width: number; height: number };
      };
      maxCaptionLength: number;
      maxCarouselImages: number;
      maxReelDuration: number;
      supportedMediaTypes: string[];
    };
  };
}

export async function quickStart(): Promise<QuickStartResponse> {
  const res = await fetch(API_BASE + '/api/posts/quick-start', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

export async function fetchAdvisorSuggestion(): Promise<{ suggestion: ContentSuggestion | null }> {
  const res = await fetch(API_BASE + '/api/content-advisor/suggest', {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

// ── Settings ──

export async function fetchSettings(): Promise<{ settings: UserSettings }> {
  const res = await fetch(API_BASE + '/api/settings', {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

export async function updateSettings(data: {
  advisorMode?: AdvisorMode;
  materialPriceMode?: boolean;
}): Promise<{ settings: UserSettings }> {
  const res = await fetch(API_BASE + '/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(data),
  });
  return handleResponseWithToast(res);
}

// ── Channels (connect/disconnect) ──

export async function connectInstagram(): Promise<{ authorizationUrl: string; state: string }> {
  const res = await fetch(API_BASE + '/api/channels/instagram/connect', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

export async function disconnectChannel(id: string): Promise<{ success: boolean }> {
  const res = await fetch(API_BASE + '/api/channels/' + id, {
    method: 'DELETE',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

export async function refreshInstagramToken(id: string): Promise<{ channel: ChannelConnection }> {
  const res = await fetch(API_BASE + '/api/channels/instagram/refresh/' + id, {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

export async function syncInstagramPosts(): Promise<{ synced: number; skipped: number; errors: string[] }> {
  const res = await fetch(API_BASE + '/api/channels/instagram/sync', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

// ── Activity Log ──

export async function fetchActivityLog(page = 1, limit = 20): Promise<{ entries: ActivityLogEntry[]; page: number; limit: number }> {
  const res = await fetch(API_BASE + '/api/activity-log?page=' + page + '&limit=' + limit, {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

// ── Content Ideas ──

export async function fetchContentIdeas(contentType: ContentType): Promise<{ ideas: ContentIdea[] }> {
  const res = await fetch(API_BASE + '/api/content-ideas?contentType=' + contentType, {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

export async function generateContentIdeas(contentType: ContentType): Promise<{ ideas: ContentIdea[] }> {
  const res = await fetch(API_BASE + '/api/content-ideas/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ contentType }),
  });
  return handleResponseWithToast(res);
}

export async function useContentIdea(ideaId: string): Promise<{ idea: ContentIdea }> {
  const res = await fetch(API_BASE + '/api/content-ideas/' + ideaId + '/use', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

export async function dismissContentIdea(ideaId: string): Promise<{ success: boolean }> {
  const res = await fetch(API_BASE + '/api/content-ideas/' + ideaId, {
    method: 'DELETE',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

// ── Quote Generation ──

export async function generateQuote(data: {
  customerText?: string;
  mediaItemIds?: string[];
  jobberRequestId?: string;
  manualRequestId?: string;
}): Promise<QuoteDraft> {
  const res = await fetch(API_BASE + '/api/quotes/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(data),
  });
  return handleResponseWithToast(res);
}

export async function fetchDrafts(): Promise<QuoteDraft[]> {
  const res = await fetch(API_BASE + '/api/quotes/drafts', {
    headers: { ...authHeaders() },
  });
  const data = await handleResponse<{ drafts: QuoteDraft[] }>(res);
  return data.drafts;
}

export async function fetchDraft(id: string, params?: Record<string, string>): Promise<QuoteDraft> {
  const query = params ? '?' + new URLSearchParams(params).toString() : '';
  const res = await fetch(API_BASE + '/api/quotes/drafts/' + id + query, {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

export async function fetchDraftEmailContext(draftId: string): Promise<import('shared').DraftEmailContextResponse> {
  const res = await fetch(API_BASE + '/api/quotes/drafts/' + draftId + '/email-context', {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

export async function updateDraft(id: string, updates: QuoteDraftUpdate): Promise<QuoteDraft> {
  const res = await fetch(API_BASE + '/api/quotes/drafts/' + id, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(updates),
  });
  return handleResponseWithToast(res);
}

export async function patchDraftSqft(id: string, sqftOverride: number | null): Promise<QuoteDraft> {
  const res = await fetch(API_BASE + '/api/quotes/drafts/' + id, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ sqftOverride }),
  });
  return handleResponseWithToast(res);
}

export async function reviseDraft(
  draftId: string,
  feedbackText: string,
  createRule?: boolean,
): Promise<QuoteDraft & { ruleCreated?: { id: string; name: string }; ruleCreationError?: string }> {
  const res = await fetch(API_BASE + '/api/quotes/drafts/' + draftId + '/revise', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ feedbackText, ...(createRule ? { createRule: true } : {}) }),
  });
  return handleResponseWithToast(res);
}

export async function deleteDraft(id: string): Promise<void> {
  const res = await fetch(API_BASE + '/api/quotes/drafts/' + id, {
    method: 'DELETE',
    headers: { ...authHeaders() },
  });
  await handleResponseWithToast(res);
}

export async function fetchCatalog(): Promise<ProductCatalogEntry[]> {
  const data = await fetchCatalogResult();
  return data.catalog;
}

export async function fetchCatalogResult(): Promise<{ catalog: ProductCatalogEntry[]; jobber: JobberReadMeta }> {
  const res = await fetch(API_BASE + '/api/quotes/catalog', {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

export async function saveCatalog(
  entries: Array<{ name: string; unitPrice: number; description: string; category?: string }>,
): Promise<ProductCatalogEntry[]> {
  const res = await fetch(API_BASE + '/api/quotes/catalog', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ entries }),
  });
  const data = await handleResponseWithToast<{ catalog: ProductCatalogEntry[] }>(res);
  return data.catalog;
}

export async function updateCatalogEntry(
  entryId: string,
  updates: { name?: string; description?: string },
): Promise<void> {
  const res = await fetch(API_BASE + '/api/quotes/catalog/' + entryId, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(updates),
  });
  await handleResponseWithToast(res);
}

export async function reorderCatalog(
  orderedIds: string[],
): Promise<ProductCatalogEntry[]> {
  const res = await fetch(API_BASE + '/api/quotes/catalog/reorder', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ orderedIds }),
  });
  const data = await handleResponseWithToast<{ catalog: ProductCatalogEntry[] }>(res);
  return data.catalog;
}

export async function fetchTemplates(): Promise<QuoteTemplate[]> {
  const res = await fetch(API_BASE + '/api/quotes/templates', {
    headers: { ...authHeaders() },
  });
  const data = await handleResponse<{ templates: QuoteTemplate[] }>(res);
  return data.templates;
}

export async function saveTemplates(
  entries: Array<{ name: string; content: string; category?: string; lineItems?: Array<{ name: string; description: string; quantity: number; unitPrice: number }> }>,
): Promise<QuoteTemplate[]> {
  const res = await fetch(API_BASE + '/api/quotes/templates', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ entries }),
  });
  const data = await handleResponseWithToast<{ templates: QuoteTemplate[] }>(res);
  return data.templates;
}

export async function saveTemplateFromDraft(
  draftId: string,
  name: string,
  category?: string,
): Promise<{ template: QuoteTemplate; templates: QuoteTemplate[] }> {
  const res = await fetch(API_BASE + '/api/quotes/templates/from-draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ draftId, name, category }),
  });
  return handleResponseWithToast(res);
}

export async function deleteTemplate(templateId: string): Promise<QuoteTemplate[]> {
  const res = await fetch(API_BASE + '/api/quotes/templates/' + templateId, {
    method: 'DELETE',
    headers: { ...authHeaders() },
  });
  const data = await handleResponseWithToast<{ templates: QuoteTemplate[] }>(res);
  return data.templates;
}

export async function checkJobberStatus(): Promise<{ available: boolean; webhookActive: boolean; read: JobberReadMeta }> {
  const res = await fetch(API_BASE + '/api/quotes/jobber/status', {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

export async function fetchJobberRequests(opts?: { fresh?: boolean }): Promise<{ requests: JobberCustomerRequest[]; available: boolean; read: JobberReadMeta }> {
  const url = opts?.fresh
    ? API_BASE + '/api/quotes/jobber/requests?fresh=true'
    : API_BASE + '/api/quotes/jobber/requests';
  const res = await fetch(url, {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

export async function fetchJobberRequestFormData(requestId: string): Promise<{ formData: JobberRequestFormData | null }> {
  const res = await fetch(API_BASE + '/api/quotes/jobber/requests/' + requestId + '/form-data', {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

export interface JobberRequestDetail {
  id: string;
  title: string;
  clientName: string;
  description: string;
  imageUrls: string[];
  notes: Array<{ message: string; createdBy: string; createdAt: string }>;
  propertyAddress: string | null;
}

export async function fetchJobberRequestDetail(requestId: string): Promise<{ request: JobberRequestDetail | null }> {
  const res = await fetch(API_BASE + '/api/quotes/jobber/requests/' + requestId, {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

// ── Quote Corpus ──

export interface SyncResult {
  totalFetched: number;
  newQuotes: number;
  updatedQuotes: number;
  unchangedQuotes: number;
  embeddingsGenerated: number;
  durationMs: number;
  error?: string;
}

export async function syncCorpus(): Promise<SyncResult> {
  const res = await fetch(API_BASE + '/api/quotes/corpus/sync', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

export async function fetchCorpusStatus(): Promise<{ totalQuotes: number; lastSyncAt: string | null }> {
  const res = await fetch(API_BASE + '/api/quotes/corpus/status', {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}


// ── Manual Requests ──

export async function createManualRequest(payload: CreateManualRequestPayload): Promise<ManualRequest> {
  const res = await fetch(API_BASE + '/api/quotes/manual-requests', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(payload),
  });
  return handleResponseWithToast(res);
}

export async function fetchManualRequest(id: string): Promise<ManualRequest> {
  const res = await fetch(API_BASE + '/api/quotes/manual-requests/' + id, {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

/** Whether the queue's Jobber cards came from Jobber's live open leads. */
export type JobberQueueStatus =
  | { status: 'live'; days: number; complete: boolean; closuresUnavailable?: boolean; postponedUnavailable?: boolean }
  | { status: 'unavailable'; days: number };

/** The request queue: manual requests plus Jobber's open leads, with whether Jobber could be read. */
export async function fetchRequestQueue(sortBy?: 'age_asc' | 'age_desc'): Promise<{ requests: ManualRequestWithDeathclock[]; jobber: JobberQueueStatus }> {
  const params = new URLSearchParams({ include_deathclock: 'true' });
  if (sortBy) params.set('sort_by', sortBy);
  // The Requests page renders all four tabs, including Quote created and Closed, so it asks for
  // converted and Cotiza-closed leads too. No other caller uses this helper.
  params.set('include_closed', 'true');
  const res = await fetch(API_BASE + '/api/quotes/manual-requests?' + params.toString(), {
    headers: { ...authHeaders() },
  });
  return handleResponse<{ requests: ManualRequestWithDeathclock[]; jobber: JobberQueueStatus }>(res);
}

export interface EnrichedManualRequestFields {
  jobberRequestId: string;
  customerName: string;
  requestTitle: string | null;
  requestBodyText: string;
  noteHighlights: Array<{ label: string; message: string }>;
  serviceDescription: string;
}

/** Backfill sparse Jobber rows (customer names, notes) after the list loads. */
export async function enrichManualRequests(
  jobberRequestIds: string[],
): Promise<EnrichedManualRequestFields[]> {
  if (jobberRequestIds.length === 0) return [];
  const res = await fetch(API_BASE + '/api/quotes/manual-requests/enrich', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ jobberRequestIds }),
  });
  const data = await handleResponse<{ enriched: EnrichedManualRequestFields[] }>(res);
  return data.enriched;
}

export async function fetchDraftManualRequest(draftId: string): Promise<ManualRequest | null> {
  const res = await fetch(API_BASE + '/api/quotes/drafts/' + draftId + '/manual-request', {
    headers: { ...authHeaders() },
  });
  const data = await handleResponse<{ manualRequest: ManualRequest | null }>(res);
  return data?.manualRequest ?? null;
}

export async function fetchDeathclock(requestId: string): Promise<DeathclockState> {
  const res = await fetch(API_BASE + '/api/quotes/manual-requests/' + requestId + '/deathclock', {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

/** Mark a manual request's quote as sent (for manual/offline sends). */
export async function markRequestSent(
  requestId: string,
  sentAt?: string,
): Promise<ManualRequest> {
  const body: Record<string, string> = {};
  if (sentAt) body.sentAt = sentAt;
  const res = await fetch(API_BASE + '/api/quotes/requests/' + requestId + '/mark-sent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  });
  return handleResponseWithToast(res);
}

// ── Rules Engine ──

export async function fetchRules(): Promise<RuleGroupWithRules[]> {
  const res = await fetch(API_BASE + '/api/quotes/rules', {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

export async function createRule(data: {
  name: string;
  description: string;
  ruleGroupId?: string;
  isActive?: boolean;
  conditionJson?: RuleCondition;
  actionJson?: RuleAction[];
  triggerMode?: TriggerMode;
}): Promise<Rule> {
  const res = await fetch(API_BASE + '/api/quotes/rules', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(data),
  });
  return handleResponseWithToast(res);
}

export async function updateRule(id: string, data: {
  name?: string;
  description?: string;
  ruleGroupId?: string;
  isActive?: boolean;
  conditionJson?: RuleCondition | null;
  actionJson?: RuleAction[] | null;
  triggerMode?: TriggerMode;
}): Promise<Rule> {
  const res = await fetch(API_BASE + '/api/quotes/rules/' + id, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(data),
  });
  return handleResponseWithToast(res);
}

export async function deactivateRule(id: string): Promise<Rule> {
  const res = await fetch(API_BASE + '/api/quotes/rules/' + id + '/deactivate', {
    method: 'PUT',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

export async function createRuleGroup(data: {
  name: string;
  description?: string;
}): Promise<RuleGroup> {
  const res = await fetch(API_BASE + '/api/quotes/rules/groups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(data),
  });
  return handleResponseWithToast(res);
}

export async function updateRuleGroup(id: string, data: {
  name?: string;
  description?: string;
  displayOrder?: number;
}): Promise<RuleGroup> {
  const res = await fetch(API_BASE + '/api/quotes/rules/groups/' + id, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(data),
  });
  return handleResponseWithToast(res);
}

export async function deleteRuleGroup(id: string): Promise<void> {
  const res = await fetch(API_BASE + '/api/quotes/rules/groups/' + id, {
    method: 'DELETE',
    headers: { ...authHeaders() },
  });
  await handleResponseWithToast(res);
}

export async function summarizeRuleTitle(description: string): Promise<string> {
  const res = await fetch(API_BASE + '/api/quotes/rules/summarize-title', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ description }),
  });
  const data = await handleResponse<{ title: string }>(res);
  return data.title;
}

export async function regenerateRuleTitles(): Promise<{ updated: number; total: number }> {
  const res = await fetch(API_BASE + '/api/quotes/rules/regenerate-titles', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

export async function autoCategorizeRules(): Promise<{ moved: number; total: number }> {
  const res = await fetch(API_BASE + '/api/quotes/rules/auto-categorize', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

// ── Push to Jobber ──

export async function pushDraftToJobber(draftId: string): Promise<{ jobberQuoteId: string; jobberQuoteNumber: string; jobberQuoteWebUri: string }> {
  const res = await fetch(API_BASE + '/api/quotes/drafts/' + draftId + '/push', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

export async function pushDraftUpdateToJobber(draftId: string): Promise<{ jobberQuoteId: string; jobberQuoteNumber: string; jobberQuoteWebUri: string }> {
  const res = await fetch(API_BASE + '/api/quotes/drafts/' + draftId + '/push-update', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

// ── Extraction Presets ──

export interface ExtractionPreset {
  id: string;
  name: string;
  description: string;
  pattern: string;
  variableName: string;
  exampleMatches: string[];
}

export async function fetchExtractionPresets(): Promise<ExtractionPreset[]> {
  const res = await fetch(API_BASE + '/api/quotes/rules/extraction-presets', {
    headers: { ...authHeaders() },
  });
  const data = await handleResponse<{ presets: ExtractionPreset[] }>(res);
  return data.presets;
}

// ── Productivity Rates ──

export async function fetchProductivityRates(): Promise<ProductivityRate[]> {
  const res = await fetch(API_BASE + '/api/quotes/productivity-rates', {
    headers: { ...authHeaders() },
  });
  const data = await handleResponse<{ rates: ProductivityRate[] }>(res);
  return data.rates;
}

export async function updateProductivityRate(
  id: string,
  payload: UpdateProductivityRatePayload,
): Promise<ProductivityRate> {
  const res = await fetch(API_BASE + '/api/quotes/productivity-rates/' + id, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(payload),
  });
  return handleResponseWithToast(res);
}

// ── Review Quote API ──

export interface PendingReviewItem {
  id: string;
  quoteDraftId: string;
  draftNumber: number;
  jobberQuoteNumber: string | null;
  totalValue: number;
  status: string;
  submittedAt: string;
  reviewCycle: number;
  submittedBy: { id: string; name: string };
}

export interface ReviewDetailData {
  review: {
    id: string;
    quoteDraftId: string;
    status: string;
    submittedAt: string;
    completedAt: string | null;
    snapshotId: string | null;
    notes: string | null;
    createdAt: string;
    updatedAt: string;
  };
  quote: Partial<QuoteDraft>;
  feedback: Array<{
    id: string;
    reviewId: string;
    lineItemId: string;
    fieldName: string;
    comment: string;
    createdAt: string;
  }>;
  previousSnapshots: Array<{
    id: string;
    quoteDraftId: string;
    reviewId: string;
    snapshotData: string;
    createdAt: string;
  }>;
}

export interface ReviewDiffData {
  modifiedItems: Array<{
    lineItemId: string;
    productName: string;
    previous: { quantity: number; unitPrice: number; description: string };
    current: { quantity: number; unitPrice: number; description: string };
  }>;
  addedItems: Array<{
    lineItemId: string;
    productName: string;
    quantity: number;
    unitPrice: number;
  }>;
  removedItems: Array<{
    lineItemId: string;
    productName: string;
    previousQuantity: number;
    previousUnitPrice: number;
  }>;
  resolvedFeedback: Array<{
    feedbackId: string;
    content: string;
    resolvedAt: string;
  }>;
}

/** Submit a quote draft for review. */
export async function submitForReview(draftId: string): Promise<{ reviewId: string; reviewCycle: number; status: string }> {
  const res = await fetch(API_BASE + '/api/quotes/' + draftId + '/submit-review', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({}),
  });
  return handleResponseWithToast(res);
}

/** Get the pending review queue. */
export async function getPendingReviews(): Promise<PendingReviewItem[]> {
  const res = await fetch(API_BASE + '/api/reviews/pending', {
    headers: { ...authHeaders() },
  });
  const data = await handleResponse<{ reviews: PendingReviewItem[] }>(res);
  return data.reviews;
}

/** Get full review detail with feedback and quote data. */
export async function getReview(reviewId: string): Promise<ReviewDetailData> {
  const res = await fetch(API_BASE + '/api/reviews/' + reviewId, {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

/** Add feedback (comment) to a line item within a review. */
export async function addFeedback(
  reviewId: string,
  lineItemId: string,
  fieldName: string,
  comment: string,
): Promise<{ feedbackId: string; createdAt: string }> {
  const res = await fetch(API_BASE + '/api/reviews/' + reviewId + '/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ type: 'line_item', lineItemId, fieldName, content: comment }),
  });
  return handleResponseWithToast(res);
}

/** Complete a review with an outcome. */
export async function completeReview(
  reviewId: string,
  outcome: 'push_to_jobber' | 'changes_requested',
  quoteLevelComments?: string,
): Promise<{
  status: string;
  jobberQuoteId?: string;
  jobberQuoteNumber?: string;
  jobberQuoteWebUri?: string;
  reviewCompletedAt?: string;
}> {
  const res = await fetch(API_BASE + '/api/reviews/' + reviewId + '/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ outcome, quoteLevelComments }),
  });
  return handleResponseWithToast(res);
}

/** Push a reviewed quote to Jobber. */
export async function pushToJobber(reviewId: string): Promise<{ jobberQuoteId: string; jobberQuoteNumber: string; jobberQuoteWebUri: string }> {
  const res = await fetch(API_BASE + '/api/reviews/' + reviewId + '/push', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

/** Get the diff for a review cycle. */
export async function getReviewDiff(reviewId: string): Promise<ReviewDiffData> {
  const res = await fetch(API_BASE + '/api/reviews/' + reviewId + '/diff', {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

/** Re-submit a quote for review after changes. */
export async function reSubmitForReview(draftId: string): Promise<{ reviewId: string; reviewCycle: number; status: string }> {
  const res = await fetch(API_BASE + '/api/quotes/' + draftId + '/re-submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({}),
  });
  return handleResponseWithToast(res);
}

/** Get pending review count for badge display. */
export async function getPendingReviewCount(): Promise<number> {
  const res = await fetch(API_BASE + '/api/reviews/pending/count', {
    headers: { ...authHeaders() },
  });
  const data = await handleResponse<{ count: number }>(res);
  return data.count;
}

// ── Deathclock Dashboard ──

export interface DeathclockBucketCounts {
  green: number;
  yellow: number;
  orange: number;
  red: number;
  totalActive: number;
}

export async function fetchDeathclockStats(): Promise<DeathclockBucketCounts> {
  const res = await fetch(API_BASE + '/api/dashboard/deathclock-stats', {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

export interface BucketHistoryEntry {
  date: string;
  green: number;
  yellow: number;
  orange: number;
  red: number;
}

export interface DeathclockTrends {
  avg7Days: number;
  avg30Days: number;
  bucketHistory: BucketHistoryEntry[];
}

export async function fetchTrends(): Promise<DeathclockTrends> {
  const res = await fetch(API_BASE + '/api/dashboard/trends', {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

// ── Jobber Quote Import ──

export interface ImportableQuoteLineItem {
  name: string;
  description: string | null;
  quantity: number;
  unitPrice: number;
}

export interface ImportableQuote {
  id: string;
  quoteNumber: string;
  title: string | null;
  message: string | null;
  quoteStatus: string;
  jobberWebUri: string | null;
  createdAt: string;
  lineItems: ImportableQuoteLineItem[];
  client: {
    id: string;
    firstName: string | null;
    lastName: string | null;
    companyName: string | null;
  } | null;
  property: {
    address: {
      fullAddress: string;
      city: string;
      state: string;
      zipCode: string;
    } | null;
  } | null;
}

export interface ImportQuoteResult {
  draft: QuoteDraft;
  warnings: string[];
}

/** Fetch in-progress Jobber quotes that can be imported as Cotiza drafts. */
export async function fetchImportableQuotes(): Promise<{ quotes: ImportableQuote[]; available: boolean; scopeError?: boolean }> {
  const res = await fetch(API_BASE + '/api/quotes/jobber/quotes/in-progress', {
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

/** Import a Jobber quote as a Cotiza quote draft. Returns the draft + warnings. */
export async function importJobberQuote(jobberQuoteId: string): Promise<ImportQuoteResult> {
  const res = await fetch(API_BASE + '/api/quotes/jobber/quotes/' + jobberQuoteId + '/import', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

export type RequestQuoteRecommendedAction = 'import_jobber' | 'open_cotiza' | 'generate';

export interface ResolvedJobberQuote {
  id: string;
  quoteNumber: string;
  quoteStatus: string;
  jobberWebUri: string | null;
  title: string | null;
  createdAt: string;
  importedDraftId: string | null;
}

export interface ResolveRequestQuoteResult {
  jobberQuotes: ResolvedJobberQuote[];
  cotizaDraft: { id: string; draftNumber: number; jobberQuoteId: string | null } | null;
  recommendedAction: RequestQuoteRecommendedAction;
  jobberLookupFailed?: boolean;
}

/** Resolve Jobber vs Cotiza quote action for a request queue click. */
export async function resolveRequestQuote(jobberRequestId: string): Promise<ResolveRequestQuoteResult> {
  const res = await fetch(API_BASE + '/api/quotes/manual-requests/resolve-quote', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ jobberRequestId }),
  });
  return handleResponse(res);
}

/** Batch fetch active Jobber quotes for queue card badges. */
export async function fetchRequestJobberQuotes(
  jobberRequestIds: string[],
): Promise<Record<string, Array<{ quoteNumber: string; quoteStatus: string }>>> {
  const res = await fetch(API_BASE + '/api/quotes/manual-requests/jobber-quotes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ jobberRequestIds }),
  });
  const data = await handleResponse<{ quotesByRequest: Record<string, Array<{ quoteNumber: string; quoteStatus: string }>> }>(res);
  return data.quotesByRequest;
}

// ── Lead hub ──

export type LeadInfoStatus = 'open' | 'asked' | 'answered' | 'dropped';

export interface LeadInfoItem {
  id: string;
  requestId: string;
  question: string;
  status: LeadInfoStatus;
  answer: string | null;
  required: boolean;
  createdAt: string;
  updatedAt: string;
  createdVia: 'app' | 'assistant';
  updatedVia: 'app' | 'assistant';
}

export interface LeadInfoSummary {
  total: number;
  open: number;
  asked: number;
  answered: number;
  readyToQuote: boolean;
}

type Avail<T> = { availability: 'present'; value: T } | { availability: 'unavailable' | 'withheld'; reason?: string };
type ContextBlock = { status: 'ok'; text: string } | { status: 'not_connected' | 'no_address' | 'no_number' } | { status: 'failed'; reason?: string };

export interface LeadBundle {
  requestId: string;
  request: {
    outcome: string;
    request?: {
      title: Avail<string>;
      status: Avail<string>;
      clientName: Avail<string>;
      jobberWebUri: Avail<string>;
      createdAt: Avail<string>;
      requestBody: Avail<string> & { truncated?: boolean };
      notes: Array<{ message: string; createdAt?: string; createdBy?: string; truncated?: boolean }>;
      attachments: Array<{ fileName: Avail<string>; contentType: Avail<string> }>;
    } | null;
  };
  quotes: {
    jobberQuotes?: { outcome: string; items?: Array<{ id: string; quoteNumber: Avail<string>; title: Avail<string>; status: Avail<string>; jobberWebUri: Avail<string> }> };
  };
  contact: { email: string | null; phone: string | null };
  email: ContextBlock;
  phone: ContextBlock;
  infoNeeded: { items: LeadInfoItem[]; summary: LeadInfoSummary };
  contactStatus: LeadContactStatus;
  workflow?: LeadWorkflow | null;
  loggedContacts: LoggedLeadContact[];
  outreachSteps: Array<{ step: string; contactedAt: string }>;
  /** Cotiza actions whose note did not reach the Jobber request yet. */
  unsentJobberNotes?: JobberNoteStatus[];
  /** True when Cotiza could not check for unsent Jobber notes (not the same as none). */
  unsentJobberNotesUnavailable?: boolean;
  /** Trello: whether Cotiza can move cards, and the cards it moved for this lead (null when unreadable). */
  trello?: { configured: boolean; moved: Array<{ name: string; url: string }> | null };
}

/** The Jobber note Cotiza adds for an action. "failed" means the action is saved in Cotiza but Jobber didn't get the note. */
export interface JobberNoteStatus {
  id: string;
  status: 'pending' | 'posting' | 'posted' | 'failed';
  error: string | null;
  message: string | null;
  /** False when Cotiza could not record the note at all, so there is nothing to retry. */
  retryable?: boolean;
}

/** Shows a warning toast when an action saved in Cotiza but its Jobber note did not go through. */
export function warnIfJobberNoteFailed(note: JobberNoteStatus | null | undefined): void {
  if (!note || note.status !== 'failed') return;
  globalErrorListener?.({
    severity: 'warning',
    component: 'LeadHub',
    operation: 'jobber_note',
    message: note.retryable === false
      ? `Saved in Cotiza; couldn\u2019t add the Jobber note. ${note.error ?? 'Add it in Jobber by hand.'}`
      : 'Saved in Cotiza; couldn\u2019t add the Jobber note. Open the lead and press Retry.',
    actions: [],
  });
}

/** Tries again to add a Cotiza note to the Jobber request. */
export async function retryJobberNote(noteId: string): Promise<{ jobberNote: JobberNoteStatus }> {
  const res = await fetch(API_BASE + '/api/leads/jobber-notes/' + encodeURIComponent(noteId) + '/retry', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponse(res);
}

export type LeadContactChannel = 'call' | 'text' | 'email' | 'in_person' | 'other';
export type LeadContactSource = 'quo' | 'gmail' | 'jobber' | 'cotiza';

export interface LeadContactEvent {
  at: string;
  channel: LeadContactChannel | 'note' | 'request';
  direction: 'outgoing' | 'incoming';
  source: LeadContactSource;
  label: string;
  note?: string | null;
}

export interface LeadContactStatus {
  last: LeadContactEvent | null;
  next: { on: string; source: 'set' | 'suggested'; overdue: boolean; dueToday: boolean; reason: string };
  unavailable: LeadContactSource[];
  notConnected: LeadContactSource[];
  recent: LeadContactEvent[];
  /** What to do next (handbook cadence). null when it can't be worked out (e.g. quotes unreadable). */
  workflow?: LeadWorkflow | null;
  /** The checklist texts behind the row's one message (open/asked questions and "Assumed:" lines). */
  checklist?: { openQuestions: string[]; assumedLines: string[] };
}

export type LeadBucket = 'do_now' | 'waiting' | 'review' | 'closed';
export type LeadActionKind = 'intro_text' | 'reply' | 'ask_info' | 'quote_update' | 'draft_quote' | 'ben_edits' | 'wait_review' | 'send_quote' | 'quote_follow_up' | 'follow_up' | 'check_back' | 'review' | 'lost_in_trello' | 'none';

/** What Cotiza did with the lead's Trello card(s) on close, postpone or reopen. */
export interface TrelloResult {
  status: 'not_configured' | 'moved' | 'commented' | 'already' | 'none_found' | 'ambiguous' | 'partial' | 'failed';
  message: string;
  cards: Array<{ name: string; url: string; done: boolean; error?: string }>;
}
export type LeadProgress = 'lead_in' | 'getting_info' | 'ready_to_quote' | 'quote_drafted' | 'ben_review' | 'ready_to_send' | 'quote_sent';
export type LeadPipeline = 'need_info' | 'ready_to_quote' | 'quote_created' | 'closed';

/** Ben's review of a quote, as its newest ledger record carries it (worker: lead-quote-stage.ts). */
export interface LeadReviewDetail {
  at: string;
  decision: 'approved' | 'changes_requested' | 'unclear';
  summary?: string;
  requestedEdits?: string[];
  artifactUrl?: string | null;
}

/** Where a drafted quote is, so the team knows whose move it is (worker: lead-quote-stage.ts). */
export interface LeadQuoteStage {
  kind: 'none' | 'drafting' | 'changes' | 'ben_review' | 'ready_to_send' | 'sent' | 'unknown';
  quote: { id: string; number: string | null; webUri: string | null } | null;
  label: string;
  why: string;
  /** Ben's newest review of this quote, when the ledger has one. */
  review?: LeadReviewDetail | null;
}

/** The team sent a draft quote to Ben for review. */
export async function requestQuoteReview(requestId: string, quoteId: string): Promise<{ requestedAt: string; quoteStage: LeadQuoteStage; jobberNote?: JobberNoteStatus | null }> {
  const res = await fetch(API_BASE + '/api/leads/' + encodeURIComponent(requestId) + '/quotes/' + encodeURIComponent(quoteId) + '/review-request', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

/** Create the Cotiza draft quote for a lead (idempotent; returns the existing one). */
export async function createLeadDraft(requestId: string): Promise<{ draftId: string }> {
  const res = await fetch(API_BASE + '/api/leads/' + encodeURIComponent(requestId) + '/draft', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

/** The Cotiza draft already stored for this lead, or null. */
export async function fetchLeadDraft(requestId: string): Promise<{ draftId: string | null }> {
  const res = await fetch(API_BASE + '/api/leads/' + encodeURIComponent(requestId) + '/draft', { headers: { ...authHeaders() } });
  return handleResponse(res);
}

/** A lead's place in the handbook follow-up cadence and the one next action (worker: lead-workflow.ts). */
export type LeadWorkflowAction = { kind: LeadActionKind; label: string; why: string; step: string; channel: 'text' | 'call' | 'email' | 'other' };

export interface LeadWorkflow {
  bucket: LeadBucket;
  step: 1 | 2 | 3 | 4 | 5 | 'replied';
  stage: string;
  next: { on: string; source: 'set' | 'suggested'; overdue: boolean; dueToday: boolean; daysOverdue: number };
  action: LeadWorkflowAction;
  /** A smaller extra action under the main one (the handbook "quote in progress" update, or a reply). */
  secondary?: LeadWorkflowAction | null;
  progress: LeadProgress;
  /** One status per lead (worker leadPipeline). Optional until every worker serving the page has it. */
  pipeline?: LeadPipeline;
  ageDays: number | null;
  likelySpam: boolean;
  notALead: boolean;
  plan: Array<{ label: string; detail: string; state: 'done' | 'missed' | 'due' | 'upcoming' }>;
  /** Where the quote is once one is drafted; null before that. */
  quoteStage?: LeadQuoteStage | null;
  /** The team closed this lead; null while open. */
  closed?: LeadClosure | null;
  /** The lead's Trello card is in Bid Lost while the lead is still open: it sits in Review. */
  lostInTrello?: boolean;
}

export type LeadCloseReason = 'went_elsewhere' | 'too_small' | 'no_response' | 'postponed' | 'other';
export const LEAD_CLOSE_REASONS: Array<{ value: LeadCloseReason; label: string }> = [
  { value: 'went_elsewhere', label: 'Went with someone else' },
  { value: 'too_small', label: 'Too small or not our work' },
  { value: 'no_response', label: 'No response' },
  { value: 'postponed', label: 'Postponed' },
  { value: 'other', label: 'Other' },
];

export interface LeadClosure {
  reason: LeadCloseReason;
  label: string;
  note: string | null;
  checkBackOn: string | null;
  closedAt: string;
  jobberArchived: boolean;
}

export interface JobberArchiveOutcome { status: 'archived' | 'unarchived' | 'not_offered' | 'failed' | 'skipped'; message?: string }

/** Closes a lead with a reason. Postponed leads take a check-back date (default 3 months). */
export async function closeLead(requestId: string, input: { reason: LeadCloseReason; note?: string; checkBackOn?: string }): Promise<{
  closure: LeadClosure; alreadyClosed?: boolean; jobberNote: JobberNoteStatus | null; jobberArchive: JobberArchiveOutcome; trello?: TrelloResult | null; trelloReminder: boolean;
}> {
  const res = await fetch(API_BASE + '/api/leads/' + encodeURIComponent(requestId) + '/close', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(input),
  });
  return handleResponseWithToast(res);
}

export async function reopenLead(requestId: string): Promise<{ reopened: boolean; jobberNote: JobberNoteStatus | null; jobberArchive: JobberArchiveOutcome | null; trello?: TrelloResult | null; trelloReminder?: boolean }> {
  const res = await fetch(API_BASE + '/api/leads/' + encodeURIComponent(requestId) + '/reopen', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

/** Retry the Trello side of a close: move the lead's card to Bid Lost (safe to repeat). */
export async function syncLeadTrello(requestId: string): Promise<{ trello: TrelloResult; trelloReminder: boolean }> {
  const res = await fetch(API_BASE + '/api/leads/' + encodeURIComponent(requestId) + '/trello-sync', {
    method: 'POST',
    headers: { ...authHeaders() },
  });
  return handleResponseWithToast(res);
}

export interface LoggedLeadContact {
  id: string;
  requestId: string;
  channel: LeadContactChannel;
  direction: 'outgoing' | 'incoming';
  note: string | null;
  step: string | null;
  contactedAt: string;
  createdAt: string;
}

/** Last and next contact for queue cards. A lead whose status could not be worked out maps to null. */
export async function fetchLeadContactStatuses(requestIds: string[]): Promise<{ statuses: Record<string, LeadContactStatus | null> }> {
  if (!requestIds.length) return { statuses: {} };
  const res = await fetch(API_BASE + '/api/leads/contact-status?ids=' + requestIds.map(encodeURIComponent).join(','), { headers: { ...authHeaders() } });
  return handleResponse(res);
}

export async function logLeadContact(
  requestId: string,
  contact: { channel: LeadContactChannel; direction?: 'outgoing' | 'incoming'; note?: string; step?: string },
): Promise<{ contact: LoggedLeadContact; jobberNote?: JobberNoteStatus | null }> {
  const res = await fetch(API_BASE + '/api/leads/' + encodeURIComponent(requestId) + '/contacts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(contact),
  });
  return handleResponseWithToast(res);
}

export async function setLeadNextContact(requestId: string, nextContactOn: string | null): Promise<{ nextContactOn: string | null }> {
  const res = await fetch(API_BASE + '/api/leads/' + encodeURIComponent(requestId) + '/next-contact', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ nextContactOn }),
  });
  return handleResponseWithToast(res);
}

/** Marks a lead as not a real lead (true), or clears the mark (false). */
export async function setLeadNotALead(requestId: string, notALead: boolean): Promise<{ notALead: boolean; jobberNote?: JobberNoteStatus | null }> {
  const res = await fetch(API_BASE + '/api/leads/' + encodeURIComponent(requestId) + '/not-a-lead', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ notALead }),
  });
  return handleResponseWithToast(res);
}

/** Sends one text through Quo after the team confirmed it. The server takes the number from Jobber. */
export async function sendLeadText(requestId: string, text: string, step?: string): Promise<
  { sent: true; logged: true; contact: LoggedLeadContact; jobberNote?: JobberNoteStatus | null } | { sent: true; logged: false; warning: string }
> {
  const res = await fetch(API_BASE + '/api/leads/' + encodeURIComponent(requestId) + '/send-text', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ text, step }),
  });
  return handleResponseWithToast(res);
}

export async function fetchLead(requestId: string): Promise<LeadBundle> {
  const res = await fetch(API_BASE + '/api/leads/' + encodeURIComponent(requestId), { headers: { ...authHeaders() } });
  return handleResponse(res);
}

/** A request photo as an object URL (photos need the session header, so <img src> can't fetch them directly). */
export async function fetchLeadPhotoUrl(requestId: string, index: number): Promise<string> {
  const res = await fetch(API_BASE + '/api/leads/' + encodeURIComponent(requestId) + '/photos/' + index, { headers: { ...authHeaders() } });
  if (!res.ok) throw await parseErrorBody(res);
  return URL.createObjectURL(await res.blob());
}

export async function fetchLeadSummaries(requestIds: string[]): Promise<{ summaries: Record<string, LeadInfoSummary> }> {
  if (!requestIds.length) return { summaries: {} };
  const res = await fetch(API_BASE + '/api/leads/summaries?ids=' + requestIds.map(encodeURIComponent).join(','), { headers: { ...authHeaders() } });
  return handleResponse(res);
}

export async function addLeadInfo(requestId: string, question: string, required = true): Promise<{ item: LeadInfoItem }> {
  const res = await fetch(API_BASE + '/api/leads/' + encodeURIComponent(requestId) + '/info', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ question, required }),
  });
  return handleResponseWithToast(res);
}

export async function updateLeadInfo(itemId: string, changes: { status?: LeadInfoStatus; answer?: string | null; question?: string }): Promise<{ item: LeadInfoItem }> {
  const res = await fetch(API_BASE + '/api/leads/info/' + encodeURIComponent(itemId), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(changes),
  });
  return handleResponseWithToast(res);
}
