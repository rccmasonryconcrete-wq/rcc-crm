import { ApiError } from "@workspace/api-client-react";

export function apiErrorBody<T = unknown>(err: unknown): T | null {
  if (err instanceof ApiError) {
    return (err.data as T | null) ?? null;
  }
  return null;
}
