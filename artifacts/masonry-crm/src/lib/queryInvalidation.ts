import type { QueryClient } from "@tanstack/react-query";
import {
  getListLeadsQueryKey,
  getListJobsQueryKey,
  getListClientsQueryKey,
  getListScheduleEntriesQueryKey,
} from "@workspace/api-client-react";

/**
 * Invalidate every cache that surfaces customer-related data.
 *
 * The leads list, jobs list, clients list, and schedule entries list are
 * all denormalized views that join the same underlying customer rows:
 *  - Scheduled Leads (jobs.tsx) shows `job.clientName`,
 *    `job.leadRccNumber`, `job.leadCompany`, `job.leadPhone`.
 *  - Lead Pipeline (leads.tsx) shows joined client data.
 *  - Schedule (schedule.tsx) shows `event.clientName` produced by a
 *    server-side `firstName || ' ' || lastName` join on clients.
 *
 * Without this fan-out invalidation, editing a client on the Clients page
 * (or a lead on the Lead Pipeline) leaves the Scheduled Leads cards and
 * Schedule events showing the stale joined name/RCC#/company until a
 * hard refresh.
 *
 * Call this from any mutation success handler that touches a lead, client,
 * job, schedule entry, or worker assignment.
 */
export function invalidateCustomerData(queryClient: QueryClient): void {
  queryClient.invalidateQueries({ queryKey: getListLeadsQueryKey() });
  queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
  queryClient.invalidateQueries({ queryKey: getListClientsQueryKey() });
  queryClient.invalidateQueries({ queryKey: getListScheduleEntriesQueryKey() });
}
