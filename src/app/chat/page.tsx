import { redirect } from "next/navigation";

interface ChatRedirectProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * Legacy /chat route — redirects cleanly to / while preserving query params
 * (such as ?c=<conversationId> from push notifications or bookmarks).
 */
export default async function ChatRedirectPage({ searchParams }: ChatRedirectProps) {
  const resolved = await searchParams;
  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(resolved)) {
    if (typeof value === "string") {
      params.set(key, value);
    } else if (Array.isArray(value)) {
      for (const v of value) params.append(key, v);
    }
  }

  const query = params.toString();
  redirect(query ? `/?${query}` : "/");
}
