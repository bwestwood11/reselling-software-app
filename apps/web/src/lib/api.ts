import type {
  AccountabilityTaskInput,
  ScanAnalysis,
  ScanConfig,
  ScanEbayResult,
  ScanMergeCandidate,
  ScanMergeResult,
  ScanMode,
  ScanSession,
  ScanTier,
} from "@repo/types";
import { getGaClientId, getGaSessionId } from "./gtag";

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public data?: unknown
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export type MercariLoginResult =
  | { status: "connected"; accountName: string | null }
  | { status: "code_required"; destination: string | null; expiresAt: string };

async function request<T>(
  path: string,
  options?: RequestInit
): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    credentials: "include",
    headers: {
      // Only send Content-Type when there is a body to avoid Fastify's FST_ERR_CTP_EMPTY_JSON_BODY;
      // FormData sets its own multipart Content-Type (with the boundary)
      ...(options?.body && !(options.body instanceof FormData)
        ? { "Content-Type": "application/json" }
        : {}),
      ...options?.headers,
    },
  });

  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    // Our routes reply with `{ error }`; Fastify's default failure body puts the
    // useful text in `message` and only a generic label in `error`.
    const message =
      (typeof data.error === "string" && data.error !== "Internal Server Error" && data.error) ||
      (typeof data.message === "string" && data.message) ||
      (typeof data.error === "string" && data.error) ||
      "Request failed";
    throw new ApiError(res.status, message, data);
  }

  return data as T;
}

// ─── Inventory ────────────────────────────────────────────────────────────────

export const inventoryApi = {
  list: (params?: Record<string, string>) => {
    const qs = params ? `?${new URLSearchParams(params).toString()}` : "";
    return request<any>(`/api/inventory${qs}`);
  },
  get: (id: string) => request<any>(`/api/inventory/${id}`),
  create: (body: unknown) =>
    request<any>("/api/inventory", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  update: (id: string, body: unknown) =>
    request<any>(`/api/inventory/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  delete: (id: string) =>
    request<any>(`/api/inventory/${id}`, { method: "DELETE" }),
  updateStatus: (id: string, status: string) =>
    request<any>(`/api/inventory/${id}/status`, {
      method: "PATCH",
      body: JSON.stringify({ status }),
    }),
  markSold: (
    id: string,
    body: {
      soldPrice: number;
      soldVia?: string | null;
      soldNote?: string | null;
      soldAt?: string;
      /** Listing ids explicitly chosen to also delist from their marketplace. */
      delistListingIds?: string[];
    }
  ) =>
    request<any>(`/api/inventory/${id}/mark-sold`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getPrefill: (id: string, marketplace: string) =>
    request<any>(`/api/inventory/${id}/prefill?marketplace=${encodeURIComponent(marketplace)}`),
};

// ─── Listings ─────────────────────────────────────────────────────────────────

export const listingsApi = {
  list: (params?: Record<string, string>) => {
    const qs = params ? `?${new URLSearchParams(params).toString()}` : "";
    return request<any>(`/api/listings${qs}`);
  },
  get: (id: string) => request<any>(`/api/listings/${id}`),
  create: (body: unknown) =>
    request<any>("/api/listings", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  crosslist: (body: unknown) =>
    request<any>("/api/listings/crosslist", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  update: (id: string, body: unknown) =>
    request<any>(`/api/listings/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  delete: (id: string) =>
    request<any>(`/api/listings/${id}`, { method: "DELETE" }),
  publish: (id: string) =>
    request<any>(`/api/listings/${id}/publish`, { method: "POST" }),
  delist: (id: string) =>
    request<any>(`/api/listings/${id}/delist`, { method: "POST" }),
  markSold: (id: string, soldPrice?: number) =>
    request<any>(`/api/listings/${id}/mark-sold`, {
      method: "POST",
      body: JSON.stringify(soldPrice != null ? { soldPrice } : {}),
    }),
};

// ─── Marketplaces ─────────────────────────────────────────────────────────────

export const marketplacesApi = {
  listConnections: () => request<any>("/api/marketplaces/connections"),
  deleteConnection: (id: string) =>
    request<any>(`/api/marketplaces/connections/${id}`, { method: "DELETE" }),
  getAuthUrl: (marketplace: string) =>
    request<any>(`/api/marketplaces/oauth/${marketplace}/authorize`),
  getEbayPolicies: () => request<any>("/api/marketplaces/ebay/policies"),
  setupEbayPolicies: () =>
    request<any>("/api/marketplaces/ebay/setup-policies", { method: "POST" }),
  getEbayCategorySuggestions: (q: string) =>
    request<any>(`/api/marketplaces/ebay/category-suggestions?q=${encodeURIComponent(q)}`),
  getEbayCategoryAspects: (categoryId: string) =>
    request<any>(`/api/marketplaces/ebay/category-aspects?categoryId=${encodeURIComponent(categoryId)}`),
  // Store a captured Mercari token (does NOT call Mercari — just stores in DB)
  connectMercariToken: (accessToken: string, accountId?: string, accountName?: string) =>
    request<any>("/api/marketplaces/mercari/connect-token", {
      method: "POST",
      body: JSON.stringify({ accessToken, accountId, accountName }),
    }),
  // Connect Mercari with email + password (server-side login, no extension)
  getMercariLoginConfig: () =>
    request<{ success: boolean; data: { enabled: boolean } }>("/api/marketplaces/mercari/login/config"),
  startMercariLogin: (email: string, password: string) =>
    request<{ success: boolean; data: MercariLoginResult }>("/api/marketplaces/mercari/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  submitMercariLoginCode: (code: string) =>
    request<{ success: boolean; data: MercariLoginResult }>("/api/marketplaces/mercari/login/code", {
      method: "POST",
      body: JSON.stringify({ code }),
    }),
  cancelMercariLogin: () => request<any>("/api/marketplaces/mercari/login", { method: "DELETE" }),
  getMercariAddresses: () => request<any>("/api/marketplaces/mercari/addresses"),
  // Returns { jobId } when dispatching to the extension, or { data: addresses[] } when called
  // from mobile (body contains addresses). Web always gets a jobId back.
  triggerRefreshMercariAddresses: () =>
    request<any>("/api/marketplaces/mercari/refresh-addresses", { method: "POST" }),
  setMercariPreferredAddress: (addressId: number) =>
    request<any>("/api/marketplaces/mercari/preferred-address", {
      method: "PATCH",
      body: JSON.stringify({ addressId }),
    }),
  setMercariPreferredShippingMethod: (method: "SOYO" | "PREPAID") =>
    request<any>("/api/marketplaces/mercari/preferred-shipping-method", {
      method: "PATCH",
      body: JSON.stringify({ method }),
    }),
  // Mercari publishing preferences (always-use-ZenRows toggle, ZenRows availability)
  getMercariSettings: () =>
    request<{
      success: boolean;
      data: { alwaysUseZenRows: boolean; zenRowsAvailable: boolean };
    }>("/api/mercari/settings"),
  setMercariAlwaysUseZenRows: (alwaysUseZenRows: boolean) =>
    request<any>("/api/mercari/settings", {
      method: "PATCH",
      body: JSON.stringify({ alwaysUseZenRows }),
    }),
  // Who posts, delists and checks for sales on Mercari/Poshmark: Omventa's servers (default)
  // or the user's Chrome extension.
  getAutomation: () =>
    request<{ success: boolean; data: AutomationStatus[] }>("/api/marketplaces/automation"),
  setAutomationMode: (marketplace: "MERCARI" | "POSHMARK", mode: AutomationMode) =>
    request<any>(`/api/marketplaces/automation/${marketplace.toLowerCase()}`, {
      method: "PUT",
      body: JSON.stringify({ mode }),
    }),
  checkSalesNow: (marketplace: "MERCARI" | "POSHMARK") =>
    request<any>(`/api/marketplaces/automation/${marketplace.toLowerCase()}/check-now`, {
      method: "POST",
    }),
};

export type AutomationMode = "server" | "extension";

export interface AutomationStatus {
  marketplace: "MERCARI" | "POSHMARK";
  connected: boolean;
  serverAvailable: boolean;
  preferred: AutomationMode;
  effective: AutomationMode;
  extensionOnline: boolean;
  serverSoldDetection: boolean;
  lastStatusCheckAt: string | null;
  soldCheckIntervalMinutes: number;
}

// ─── eBay Import ──────────────────────────────────────────────────────────────

export const importApi = {
  getImportableListings: (params?: {
    status?: string;
    showImported?: boolean;
    page?: number;
    limit?: number;
    search?: string;
  }) => {
    const entries = Object.entries(params ?? {})
      .filter(([, v]) => v !== undefined && v !== "")
      .map(([k, v]) => [k, String(v)] as [string, string]);
    const qs = entries.length > 0 ? `?${new URLSearchParams(entries).toString()}` : "";
    return request<any>(`/api/marketplaces/ebay/importable-listings${qs}`);
  },

  importItems: (ebayItemIds: string[], costPrices?: Record<string, number>) =>
    request<any>("/api/marketplaces/ebay/import", {
      method: "POST",
      body: JSON.stringify({ ebayItemIds, costPrices }),
    }),
};

// ─── Mercari jobs ─────────────────────────────────────────────────────────────

export const mercariApi = {
  listJobs: (params?: { status?: string; limit?: string }) => {
    const qs = params ? `?${new URLSearchParams(params as Record<string, string>).toString()}` : "";
    return request<any>(`/api/mercari/jobs${qs}`);
  },
  getJob: (jobId: string) => request<any>(`/api/mercari/jobs/${jobId}`),
  getJobForListing: (listingId: string) =>
    request<any>(`/api/mercari/jobs?listingId=${listingId}&limit=1`),
  getCategories: (parentId?: string, search?: string, limit?: number) => {
    const params = new URLSearchParams();
    if (parentId !== undefined) params.set("parentId", parentId);
    if (search) params.set("search", search);
    if (limit) params.set("limit", String(limit));
    return request<any>(`/api/mercari/categories?${params.toString()}`);
  },
  getShippingCarriers: (params: {
    categoryId?: number;
    packageWeight: number;
    dimension?: { length: number; width: number; height: number };
  }) =>
    request<any>("/api/mercari/shipping/carriers", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  // NOTE: Mercari email/password login has been removed from the client. The API routes
  // (/api/mercari/login/start + /verify, backed by Browserless + CapSolver) still exist but are
  // dead code — Mercari's reCAPTCHA Enterprise blocked the automated session, and the flow
  // required users to hand over their marketplace password. Connect via the extension instead.
};

// ─── Poshmark jobs ────────────────────────────────────────────────────────────

export const poshmarkApi = {
  getJob: (jobId: string) => request<any>(`/api/poshmark/jobs/${jobId}`),
};

// ─── Dashboard ────────────────────────────────────────────────────────────────

export const dashboardApi = {
  getStats: () => request<any>("/api/dashboard/stats"),
  getTrend: (params: { preset: string; startDate?: string; endDate?: string }) => {
    const qs = new URLSearchParams({ preset: params.preset });
    if (params.startDate) qs.set("startDate", params.startDate);
    if (params.endDate) qs.set("endDate", params.endDate);
    return request<any>(`/api/dashboard/trend?${qs.toString()}`);
  },
};

// ─── Analytics ────────────────────────────────────────────────────────────────

export const analyticsApi = {
  /** Sales report for an inclusive YYYY-MM-DD range, compared with the period just before it. */
  getReport: (params: { start: string; end: string }) =>
    request<any>(`/api/analytics?${new URLSearchParams(params).toString()}`),
};

// ─── Accountability ───────────────────────────────────────────────────────────

export const accountabilityApi = {
  /** Tasks due on a local YYYY-MM-DD date, plus the 7-day completion strip ending on it. */
  getDay: (date: string) =>
    request<any>(
      `/api/accountability?${new URLSearchParams({ date, tz: String(new Date().getTimezoneOffset()) })}`
    ),
  createPerson: (body: { name: string; color: string }) =>
    request<any>("/api/accountability/people", { method: "POST", body: JSON.stringify(body) }),
  updatePerson: (id: string, body: { name?: string; color?: string }) =>
    request<any>(`/api/accountability/people/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  removePerson: (id: string) =>
    request<any>(`/api/accountability/people/${id}`, { method: "DELETE" }),
  createTask: (body: AccountabilityTaskInput) =>
    request<any>("/api/accountability/tasks", { method: "POST", body: JSON.stringify(body) }),
  updateTask: (id: string, body: AccountabilityTaskInput) =>
    request<any>(`/api/accountability/tasks/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  removeTask: (id: string) =>
    request<any>(`/api/accountability/tasks/${id}`, { method: "DELETE" }),
  checkin: (id: string, body: { date: string; progress?: number; completed?: boolean }) =>
    request<any>(`/api/accountability/tasks/${id}/checkin`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
};

// ─── Sync ─────────────────────────────────────────────────────────────────────

export const syncApi = {
  syncAll: () => request<any>("/api/sync/all", { method: "POST" }),
  syncListing: (id: string) =>
    request<any>(`/api/sync/listing/${id}`, { method: "POST" }),
  importFromEbay: () => request<any>("/api/sync/import-ebay", { method: "POST" }),
  getEvents: (params?: Record<string, string>) => {
    const qs = params ? `?${new URLSearchParams(params).toString()}` : "";
    return request<any>(`/api/sync/events${qs}`);
  },
};

// ─── Upload ───────────────────────────────────────────────────────────────────

export const uploadApi = {
  uploadImage: async (
    file: File,
    options?: { removeBackground?: boolean; flatLay?: boolean; ironing?: boolean; ghostMannequin?: boolean }
  ): Promise<{ url: string; key: string }> => {
    const formData = new FormData();
    formData.append("file", file);

    const params = new URLSearchParams();
    if (options?.removeBackground) params.set("removeBackground", "true");
    if (options?.flatLay) params.set("flatLay", "true");
    if (options?.ironing) params.set("ironing", "true");
    if (options?.ghostMannequin) params.set("ghostMannequin", "true");
    const qs = params.size ? `?${params.toString()}` : "";
    const res = await fetch(`${API_BASE}/api/upload${qs}`, {
      method: "POST",
      credentials: "include",
      body: formData,
    });

    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      throw new ApiError(res.status, data.error ?? "Upload failed", data);
    }

    return (data as { data: { url: string; key: string } }).data;
  },

  /** Re-runs an AI photo tool on an image that's already been uploaded (e.g. an existing inventory photo). */
  reprocessImage: async (
    url: string,
    options: { removeBackground?: boolean; flatLay?: boolean; ironing?: boolean; ghostMannequin?: boolean }
  ): Promise<{ url: string; key: string }> => {
    const res = await fetch(`${API_BASE}/api/upload/reprocess`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, options }),
    });

    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      throw new ApiError(res.status, data.error ?? "AI edit failed", data);
    }

    return (data as { data: { url: string; key: string } }).data;
  },
};

// ─── Subscriptions ────────────────────────────────────────────────────────────

export const subscriptionApi = {
  getCurrent: () => request<any>("/api/subscriptions/current"),
  createCheckout: (plan: string, interval: "monthly" | "yearly" = "monthly") =>
    request<any>("/api/subscriptions/checkout", {
      method: "POST",
      body: JSON.stringify({
        plan,
        interval,
        gaClientId: getGaClientId(),
        gaSessionId: getGaSessionId(),
      }),
    }),
  createTopupCheckout: (packs = 1) =>
    request<any>("/api/subscriptions/topup-checkout", {
      method: "POST",
      body: JSON.stringify({
        packs,
        gaClientId: getGaClientId(),
        gaSessionId: getGaSessionId(),
      }),
    }),
  verifySession: (sessionId: string) =>
    request<any>("/api/subscriptions/verify-session", {
      method: "POST",
      body: JSON.stringify({ sessionId }),
    }),
  createPortal: () =>
    request<any>("/api/subscriptions/portal", { method: "POST" }),
  endTrial: () =>
    request<any>("/api/subscriptions/end-trial", { method: "POST" }),
};

// ─── Sources ─────────────────────────────────────────────────────────────────

export const sourcesApi = {
  list: () => request<any>("/api/sources"),
  getStats: () => request<any>("/api/sources/stats"),
  get: (id: string) => request<any>(`/api/sources/${id}`),
  create: (body: { name: string; parentId?: string }) =>
    request<any>("/api/sources", { method: "POST", body: JSON.stringify(body) }),
  update: (id: string, body: { name?: string; parentId?: string | null }) =>
    request<any>(`/api/sources/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  delete: (id: string) =>
    request<any>(`/api/sources/${id}`, { method: "DELETE" }),
};

// ─── AI ───────────────────────────────────────────────────────────────────────

export const aiApi = {
  generateDescription: (imageUrls: string[], title?: string) =>
    request<{ success: true; data: { description: string } }>("/api/ai/generate", {
      method: "POST",
      body: JSON.stringify({ imageUrls, title }),
    }),
};

// ─── Photo scanner ────────────────────────────────────────────────────────────

type Data<T> = { success: true; data: T };

export const scanApi = {
  getConfig: () => request<Data<ScanConfig>>("/api/scan/config"),
  /** Opens a scan (checks credits); every analyze/merge call of that scan sends the scanId. */
  start: (tier: ScanTier) =>
    request<Data<ScanSession>>("/api/scan/start", {
      method: "POST",
      body: JSON.stringify({ tier }),
    }),
  /** Sends the views as JPEG files (multipart), not base64: fields first, then one file per view. */
  analyze: ({ scanId, mode, views }: { scanId: string; mode: ScanMode; views: { label: string; blob: Blob }[] }) => {
    const form = new FormData();
    form.append("scanId", scanId);
    form.append("mode", mode);
    form.append("labels", JSON.stringify(views.map((v) => v.label)));
    views.forEach((v, i) => form.append("views", v.blob, `view-${i}.jpg`));
    return request<Data<ScanAnalysis>>("/api/scan/analyze", { method: "POST", body: form });
  },
  merge: (body: { scanId: string; candidates: ScanMergeCandidate[] }) =>
    request<Data<ScanMergeResult>>("/api/scan/merge", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  ebay: (queries: string[]) =>
    request<Data<ScanEbayResult[]>>("/api/scan/ebay", {
      method: "POST",
      body: JSON.stringify({ queries }),
    }),
};

export { ApiError };
