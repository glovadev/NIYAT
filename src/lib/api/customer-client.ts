"use client";

import { auth } from "@/lib/firebase/client";

/**
 * Attaches the signed-in customer's Firebase ID token (`Authorization: Bearer <idToken>`)
 * to outgoing API requests so route handlers never depend solely on cookies.
 */
export async function getCustomerAuthHeaders(
  initHeaders?: HeadersInit,
  forceRefresh = false
): Promise<Headers> {
  const headers = new Headers(initHeaders || {});

  if (headers.has("Authorization")) {
    return headers;
  }

  try {
    if (auth && typeof (auth as { authStateReady?: () => Promise<void> }).authStateReady === "function") {
      await (auth as { authStateReady: () => Promise<void> }).authStateReady();
    }
    const currentUser = auth?.currentUser;
    if (currentUser) {
      const idToken = await currentUser.getIdToken(forceRefresh);
      if (idToken) {
        headers.set("Authorization", `Bearer ${idToken}`);
      }
    }
  } catch {
    // Non-blocking if Firebase Auth is unavailable
  }

  return headers;
}

/**
 * Fetch wrapper for authenticated customer storefront requests.
 * - Attaches `Authorization: Bearer <FirebaseIdToken>` + `credentials: "include"`.
 * - On HTTP 401 when a Firebase user is signed in, refreshes the ID token,
 *   re-establishes `/api/auth/session` (for SSR pages like `/order-confirmation`),
 *   and retries the request once.
 */
export async function customerRawFetch(
  url: string,
  options: RequestInit = {}
): Promise<Response> {
  const headers = await getCustomerAuthHeaders(options.headers, false);
  const res = await fetch(url, {
    credentials: "include",
    ...options,
    headers,
  });

  if (res.status === 401 && auth?.currentUser) {
    try {
      const freshToken = await auth.currentUser.getIdToken(true);
      if (freshToken) {
        await fetch("/api/auth/session", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ idToken: freshToken }),
        }).catch(() => undefined);

        const retryHeaders = new Headers(options.headers || {});
        retryHeaders.set("Authorization", `Bearer ${freshToken}`);
        return fetch(url, {
          credentials: "include",
          ...options,
          headers: retryHeaders,
        });
      }
    } catch {
      // Return original 401 response if token refresh fails
    }
  }

  return res;
}
