// IPv4 avoids the common Windows localhost (::1) versus Uvicorn (127.0.0.1)
// mismatch that makes a healthy local API appear unreachable in the browser.
// In Vite development, use the same-origin proxy so changing from port 5173
// to 5174 (or another free port) cannot create a browser CORS preflight error.
// A configured absolute URL remains available for deployed environments.
const configuredApiUrl = import.meta.env.VITE_API_BASE_URL?.trim();
const baseUrl = configuredApiUrl ? `${configuredApiUrl}/api/v1` : "/api/v1";
const REQUEST_TIMEOUT_MS = 15000;
// DOCX extraction, embedding and index synchronization are synchronous backend
// operations. Keep their client connection alive instead of reporting failure
// while the server is still completing the requested mutation.
const DOCUMENT_MUTATION_TIMEOUT_MS = 300000;
const inFlightGetRequests = new Map();

function requestKey(scope, path) {
  return `${scope}:${path}`;
}

function shareInFlightGet(key, operation) {
  const existingRequest = inFlightGetRequests.get(key);

  if (existingRequest) {
    return existingRequest;
  }

  // Coalesce identical GETs only while they are running. Results are not kept,
  // so subsequent navigation still follows each page's normal freshness rules.
  const request = operation().finally(() => {
    inFlightGetRequests.delete(key);
  });

  inFlightGetRequests.set(key, request);
  return request;
}

/** Send the current Firebase ID token with every protected backend request. */
export function authenticatedRequest(
  user,
  path,
  init = {},
  forceRefreshToken = false,
  timeoutMs = REQUEST_TIMEOUT_MS,
) {
  const method = (init.method || "GET").toUpperCase();
  const canShareRequest =
    method === "GET"
    && !init.signal
    && !forceRefreshToken;
  const key = requestKey(user?.uid || "authenticated", path);

  const performRequest = async () => {
    let token = await user.getIdToken(forceRefreshToken);

    const request = async (idToken = token) => {
      // Never leave the authentication screen waiting forever when Uvicorn or
      // Firestore is unavailable; callers can then show a useful retry action.
      const controller = new AbortController();
      const timeout = window.setTimeout(
        () => controller.abort(),
        timeoutMs,
      );
      // Combine the timeout with caller cancellation so obsolete searches stop.
      const signal = init.signal && typeof AbortSignal.any === "function"
        ? AbortSignal.any([
            controller.signal,
            init.signal,
          ])
        : controller.signal;

      try {
        return await fetch(`${baseUrl}${path}`, {
          ...init,
          signal,
          headers: {
            Authorization: `Bearer ${idToken}`,
            ...(init.body instanceof FormData
              ? {}
              : { "Content-Type": "application/json" }),
            ...init.headers,
          },
        });
      } finally {
        window.clearTimeout(timeout);
      }
    };

    let response;

    try {
      response = await request();
    } catch (error) {
      if (init.signal?.aborted) throw error;
      // Retrying a chat POST can repeat an expensive generation after the
      // browser loses the original response. Only safe, idempotent reads get
      // the short development-reload retry below.
      if (method !== "GET") {
        if (error?.name === "AbortError") {
          throw new Error(
            "The request timed out before the service returned a response.",
          );
        }
        throw new Error(
          `Cannot reach the KQ Support API at ${baseUrl}. Try again when the connection is stable.`,
        );
      }
      // Uvicorn can briefly drop a connection while --reload replaces the process.
      await new Promise((resolve) => setTimeout(resolve, 350));

      try {
        response = await request();
      } catch (retryError) {
        if (init.signal?.aborted) throw retryError;
        throw new Error(
          `Cannot reach the KQ Support API at ${baseUrl}. Start the backend and try again.`,
        );
      }
    }

    // A 401 means no protected operation was performed. Refresh a cached token
    // once, but never repeat a request that already used a freshly issued token.
    if (response.status === 401 && !forceRefreshToken) {
      token = await user.getIdToken(true);
      response = await request(token);
    }

    if (!response.ok) {
      const body = await response.json().catch(() => null);

      throw new Error(
        body?.detail || "The service could not complete that request.",
      );
    }

    return response.json();
  };

  return canShareRequest
    ? shareInFlightGet(key, performRequest)
    : performRequest();
}

export function publicRequest(
  path,
  init = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
) {
  const method = (init.method || "GET").toUpperCase();

  const performRequest = async () => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
    let response;

    try {
      response = await fetch(`${baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...init.headers,
        },
      });
    } catch {
      throw new Error(`Cannot reach the KQ Support API at ${baseUrl}.`);
    } finally {
      window.clearTimeout(timeout);
    }

    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(
        body?.detail || "The service could not complete that request.",
      );
    }

    return response.json();
  };

  return method === "GET"
    ? shareInFlightGet(requestKey("public", path), performRequest)
    : performRequest();
}

export const getPassengerTheme = () => publicRequest("/theme");

/** Guest requests generate an answer but never create conversation records. */
export const sendGuestMessage = (
  question,
  previousLanguage,
  conversationContext = [],
) => publicRequest(
  "/guest/messages",
  {
    method: "POST",
    body: JSON.stringify({
      question,
      previous_language: previousLanguage,
      conversation_context: conversationContext,
    }),
  },
  90000,
);

/** Refresh structured OAG data without exposing its subscription key. */
export const refreshFlightInformation = (flightNumber, travelDate) => publicRequest(
  "/flights/lookup",
  {
    method: "POST",
    body: JSON.stringify({
      flight_number: flightNumber,
      travel_date: travelDate,
      force_refresh: true,
    }),
  },
  20000,
);
export const getPassengerThemeForAdmin = (user) => authenticatedRequest(user, "/admin/settings/passenger-theme");
export const savePassengerTheme = (user, theme) => authenticatedRequest(user, "/admin/settings/passenger-theme", { method: "PUT", body: JSON.stringify(theme) });

export function syncProfile(user) {
  return authenticatedRequest(user, "/auth/profile/sync", {
    method: "POST",
    body: "{}",
  }, true);
}

/** Create a passenger-owned conversation without a manual language preference. */
export function createConversation(user) {
  return authenticatedRequest(user, "/conversations", {
    method: "POST",
    body: "{}",
  });
}

/** Persist a conversation only when its first message can be saved with it. */
export function startConversationWithMessage(
  user,
  question,
  previousLanguage,
  conversationContext = [],
) {
  return authenticatedRequest(
    user,
    "/conversations/messages",
    {
      method: "POST",
      body: JSON.stringify({
        question,
        previous_language: previousLanguage,
        conversation_context: conversationContext,
      }),
    },
    false,
    90000,
  );
}

/** Load the caller's saved conversation summaries for the history drawer. */
export function listConversations(user) {
  return authenticatedRequest(user, "/conversations");
}

/** Reopen one caller-owned conversation with its persisted messages and sources. */
export function getConversation(user, conversationId) {
  return authenticatedRequest(user, `/conversations/${conversationId}`);
}

/** Rename or change the pinned state of one passenger-owned conversation. */
export function updateConversation(user, conversationId, changes) {
  return authenticatedRequest(user, `/conversations/${conversationId}`, {
    method: "PATCH",
    body: JSON.stringify(changes),
  });
}

/** Permanently delete one passenger-owned conversation and its saved records. */
export function deleteConversation(user, conversationId) {
  return authenticatedRequest(user, `/conversations/${conversationId}`, {
    method: "DELETE",
  });
}

/** Mark the active conversation as ended before a passenger submits feedback. */
export function endConversation(user, conversationId) {
  return authenticatedRequest(user, `/conversations/${conversationId}/end`, {
    method: "POST",
  });
}

export function getConversationFeedback(user, conversationId) {
  return authenticatedRequest(user, `/feedback/conversations/${conversationId}`);
}

export function saveConversationFeedback(user, conversationId, rating, comment) {
  return authenticatedRequest(user, `/feedback/conversations/${conversationId}`, {
    method: "PUT",
    body: JSON.stringify({ rating, comment: comment || null }),
  });
}

/** Submit one question and receive the two persisted messages in sequence order. */
export function sendConversationMessage(
  user,
  conversationId,
  question,
  previousLanguage,
  conversationContext = [],
) {
  return authenticatedRequest(user, `/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({
      question,
      previous_language: previousLanguage,
      conversation_context: conversationContext,
    }),
  }, false, 90000);
}

// Administrator requests remain behind the same Firebase bearer-token boundary.
export const adminDocuments = (user) => authenticatedRequest(user, "/admin/documents");
export const adminAnalytics = (user, days = 30) => authenticatedRequest(user, `/admin/analytics?days=${days}`);
export const adminRagEvaluationMetrics = (
  user,
  days = 30,
  modelId = "",
  language = "all",
) => {
  const parameters = new URLSearchParams({
    days: String(days),
    language,
  });
  if (modelId) parameters.set("model_id", modelId);
  return authenticatedRequest(
    user,
    `/admin/rag-evaluation-metrics?${parameters.toString()}`,
  );
};
export const adminModels = (user) => authenticatedRequest(user, "/admin/models");
export const adminLogs = (user) => authenticatedRequest(user, "/admin/logs");

// Human-support requests use a separate lifecycle while retaining their
// original passenger conversation ID and transcript.
export const getSupportAvailability = () => publicRequest(
  "/support/availability",
);

export const createSupportRequest = (user, payload) => authenticatedRequest(
  user,
  "/support/requests",
  {
    method: "POST",
    body: JSON.stringify(payload),
  },
);

export const listSupportRequests = (user) => authenticatedRequest(
  user,
  "/support/requests",
);

export const getSupportRequest = (user, requestId) => authenticatedRequest(
  user,
  `/support/requests/${encodeURIComponent(requestId)}`,
);

export const cancelSupportRequest = (user, requestId) => authenticatedRequest(
  user,
  `/support/requests/${encodeURIComponent(requestId)}/cancel`,
  { method: "POST" },
);

export const convertSupportRequest = (user, requestId) => authenticatedRequest(
  user,
  `/support/requests/${encodeURIComponent(requestId)}/convert-to-ticket`,
  { method: "POST" },
);

export const sendSupportMessage = (
  user,
  requestId,
  messageText,
  clientMessageId,
) => authenticatedRequest(
  user,
  `/support/requests/${encodeURIComponent(requestId)}/messages`,
  {
    method: "POST",
    body: JSON.stringify({
      message_text: messageText,
      client_message_id: clientMessageId,
    }),
  },
);

export const saveSupportFeedback = (
  user,
  requestId,
  payload,
) => authenticatedRequest(
  user,
  `/support/requests/${encodeURIComponent(requestId)}/feedback`,
  {
    method: "PUT",
    body: JSON.stringify(payload),
  },
);

export const adminSupportSummary = (user) => authenticatedRequest(
  user,
  "/admin/support/summary",
);

export const adminSupportRequests = (user, params) => authenticatedRequest(
  user,
  `/admin/support/requests?${params.toString()}`,
);

export const adminSupportRequest = (user, requestId) => authenticatedRequest(
  user,
  `/admin/support/requests/${encodeURIComponent(requestId)}`,
);

export const adminSetSupportAvailability = (user, available) => (
  authenticatedRequest(
    user,
    "/admin/support/availability",
    {
      method: "PUT",
      body: JSON.stringify({ available }),
    },
  )
);

export const adminGetSupportAvailability = (user) => authenticatedRequest(
  user,
  "/admin/support/availability",
);

export const adminAcceptSupportRequest = (user, requestId) => (
  authenticatedRequest(
    user,
    `/admin/support/requests/${encodeURIComponent(requestId)}/accept`,
    { method: "POST" },
  )
);

export const adminConvertSupportRequest = (user, requestId) => (
  authenticatedRequest(
    user,
    `/admin/support/requests/${encodeURIComponent(requestId)}/convert-to-ticket`,
    { method: "POST" },
  )
);

export const adminResolveSupportRequest = (user, requestId) => (
  authenticatedRequest(
    user,
    `/admin/support/requests/${encodeURIComponent(requestId)}/resolve`,
    { method: "POST" },
  )
);

export const adminReopenSupportRequest = (user, requestId) => (
  authenticatedRequest(
    user,
    `/admin/support/requests/${encodeURIComponent(requestId)}/reopen`,
    { method: "POST" },
  )
);

export const adminDeleteSupportRequest = (user, requestId) => (
  authenticatedRequest(
    user,
    `/admin/support/requests/${encodeURIComponent(requestId)}`,
    { method: "DELETE" },
  )
);

export const adminSendSupportMessage = (
  user,
  requestId,
  messageText,
  clientMessageId,
) => authenticatedRequest(
  user,
  `/admin/support/requests/${encodeURIComponent(requestId)}/messages`,
  {
    method: "POST",
    body: JSON.stringify({
      message_text: messageText,
      client_message_id: clientMessageId,
    }),
  },
);
export const adminNotifications = (user) => authenticatedRequest(
  user,
  "/admin/notifications",
);
export const adminMarkNotificationRead = (user, eventId) => authenticatedRequest(
  user,
  `/admin/notifications/${encodeURIComponent(eventId)}/read`,
  { method: "PUT" },
);
export const adminMarkAllNotificationsRead = (user) => authenticatedRequest(
  user,
  "/admin/notifications/read-all",
  { method: "PUT" },
);
export const adminSetDefaultModel = (user, modelId) => authenticatedRequest(user, "/admin/models/default", { method: "PUT", body: JSON.stringify({ model_id: modelId }) });
export const adminGenerateModelTest = (user, modelId, prompt) => authenticatedRequest(user, "/models/generate", { method: "POST", body: JSON.stringify({ model_id: modelId, prompt }) });
export const adminUsers = (user) => authenticatedRequest(user, "/admin/users");
export const adminConversations = (user) => authenticatedRequest(user, "/admin/conversations");
export const adminConversation = (user, id) => authenticatedRequest(user, `/admin/conversations/${id}`);
function adminPageRequest(user, path, parameters, signal) {
  const query = new URLSearchParams();
  Object.entries(parameters).forEach(([key, value]) => {
    if (value !== "" && value !== null && value !== undefined) {
      query.set(key, String(value));
    }
  });
  return authenticatedRequest(user, `${path}?${query.toString()}`, { signal });
}

// Paginated management APIs return only the current table page. Cancellation
// prevents an older debounced search from replacing newer filter results.
export const adminDocumentPage = (user, parameters, signal) => adminPageRequest(
  user,
  "/admin/document-pages",
  parameters,
  signal,
);
export const adminUserPage = (user, parameters, signal) => adminPageRequest(
  user,
  "/admin/user-pages",
  parameters,
  signal,
);
export const adminConversationPage = (user, parameters, signal) => adminPageRequest(
  user,
  "/admin/conversation-pages",
  parameters,
  signal,
);
export const adminSearch = (user, query, signal) => authenticatedRequest(
  user,
  `/admin/search?query=${encodeURIComponent(query)}&limit=6`,
  { signal },
);
export const adminUpdateRole = (user, id, role) => authenticatedRequest(user, `/admin/users/${id}/role`, { method: "PATCH", body: JSON.stringify({ role }) });
export const adminUpdateStatus = (user, id, disabled) => authenticatedRequest(user, `/admin/users/${id}/status`, { method: "PATCH", body: JSON.stringify({ disabled }) });
export const adminUpdateDisplayName = (user, id, displayName) => authenticatedRequest(
  user,
  `/admin/users/${id}/display-name`,
  {
    method: "PATCH",
    body: JSON.stringify({ display_name: displayName }),
  },
);
export const adminDeleteUser = (user, id) => authenticatedRequest(
  user,
  `/admin/users/${id}`,
  { method: "DELETE" },
);
export const adminDeleteConversation = (user, id) => authenticatedRequest(
  user,
  `/admin/conversations/${id}`,
  { method: "DELETE" },
);
export const adminDeleteDocument = (user, id) => authenticatedRequest(user, `/admin/documents/${id}`, { method: "DELETE" }, false, DOCUMENT_MUTATION_TIMEOUT_MS);
export const adminProcessDocument = (user, id) => authenticatedRequest(user, `/admin/documents/${id}/process`, { method: "POST" }, false, DOCUMENT_MUTATION_TIMEOUT_MS);
export const adminUpdateDocument = (user, id, title, category) => authenticatedRequest(user, `/admin/documents/${id}`, { method: "PATCH", body: JSON.stringify({ title, category }) });
export const adminDocumentContent = (user, id) => authenticatedRequest(user, `/admin/documents/${id}/content`);
export const adminSaveDocumentContent = (user, id, content) => authenticatedRequest(user, `/admin/documents/${id}/content`, { method: "PUT", body: JSON.stringify({ content }) }, false, DOCUMENT_MUTATION_TIMEOUT_MS);
export const adminDocumentVersions = (user, id) => authenticatedRequest(user, `/admin/documents/${id}/versions`);
export const adminRestoreDocumentVersion = (user, id, version) => authenticatedRequest(user, `/admin/documents/${id}/versions/${version}/restore`, { method: "POST" }, false, DOCUMENT_MUTATION_TIMEOUT_MS);
export function adminUploadDocument(user, file) {
  const form = new FormData();
  form.append("file", file);
  return authenticatedRequest(user, "/admin/documents", { method: "POST", body: form, headers: {} }, false, DOCUMENT_MUTATION_TIMEOUT_MS);
}
