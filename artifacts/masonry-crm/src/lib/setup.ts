import { useQuery } from "@tanstack/react-query";
import { apiGet } from "@/lib/api";

export type SetupStepKey =
  | "trial" | "company" | "brand" | "services" | "test_email" | "payments" | "project_manager" | "share_form" | "quickbooks" | "team";

export type SetupStatus = {
  steps: { key: SetupStepKey; required: boolean; done: boolean }[];
  doneCount: number;
  totalCount: number;
  complete: boolean;
  dismissed: boolean;
  hasAccess: boolean;
  intakeUrl: string;
  stripe: { available: boolean; connected: boolean; ready: boolean; payoutsReady: boolean; detailsSubmitted: boolean };
};

export type SetupProfile = {
  name: string;
  phone: string | null;
  email: string | null;
  website: string | null;
  address: string | null;
  hasLogo: boolean;
  brandColor: string | null;
  services: string[];
  serviceArea: string | null;
  businessHours: string | null;
  licenseNumber: string | null;
  intakeHeadline: string | null;
  thankYouMessage: string | null;
  thankYouDefault: string;
  emailSignature: string | null;
  depositPercent: number;
  pmEnabled: boolean;
  pmReminderDays: number;
  pmTone: "friendly" | "professional" | "brief";
};

export const SETUP_STATUS_KEY = ["setup-status"];
export const SETUP_PROFILE_KEY = ["setup-profile"];

export const useSetupStatus = (enabled = true) =>
  useQuery({ queryKey: SETUP_STATUS_KEY, queryFn: () => apiGet<SetupStatus>("/onboarding/status"), enabled, retry: false });

export const useSetupProfile = (enabled = true) =>
  useQuery({ queryKey: SETUP_PROFILE_KEY, queryFn: () => apiGet<SetupProfile>("/onboarding/profile"), enabled, retry: false });
