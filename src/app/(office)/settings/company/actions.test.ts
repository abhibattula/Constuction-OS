/**
 * THE "SAVE SETTINGS" BUTTON, DRIVEN — the wiring between three boxes and
 * three columns (T089a, FR-033d).
 *
 * The parsing rules have their own suite (`modules/opportunity/service-area`)
 * and the page is rendered and asserted. What nothing drove was the action
 * between them, and the gap is not theoretical: swapping two lines so the
 * states box writes `service_area_counties` and the counties box writes
 * `service_area_states` was green across eight files and a hundred and thirty
 * tests. Every company that used the settings page would silently store a
 * service area that matches nothing, and the opportunities page would say
 * "configured" over an empty list — precisely the outcome FR-033d exists to
 * forbid, reached by a transposition nobody could see.
 *
 * `parseStateCodes` / `parseCountyCodes` / `parseNaicsCodes` are the REAL
 * ones. Mocking them would test the mock, and the second case below is about
 * a refusal one of them raises reaching the contractor as a sentence.
 * `updateCompanySettings` is the only thing replaced, so the assertion can be
 * on what the action actually composed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

class RedirectSignal extends Error {
  constructor(readonly url: string) {
    super(`redirect: ${url}`);
  }
}

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new RedirectSignal(url);
  },
}));
vi.mock("@/lib/auth", () => ({
  AuthError: class AuthError extends Error {},
  requireRole: vi.fn(async () => ({ userId: "u", companyId: "c", role: "owner_office" })),
}));

const { updateCompanySettingsMock } = vi.hoisted(() => ({ updateCompanySettingsMock: vi.fn() }));
vi.mock("@/modules/company", async () => {
  const actual = await vi.importActual<typeof import("@/modules/company")>("@/modules/company");
  return { ...actual, updateCompanySettings: updateCompanySettingsMock };
});

import { updateSettingsAction } from "./actions";

/** The fields the form always submits, so a case only has to name what it is about. */
function formData(overrides: Record<string, string> = {}): FormData {
  const values: Record<string, string> = {
    name: "Roof Co",
    brandColor: "",
    termsText: "",
    depositType: "",
    depositValue: "",
    taxRatePercent: "",
    proposalExpiryDays: "30",
    ackMessageTemplate: "",
    assignmentRule: "",
    signVerificationMode: "otp_sms",
    tradeClassification: "",
    serviceAreaStates: "",
    serviceAreaCounties: "",
    ...overrides,
  };
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.append(key, value);
  return data;
}

/** The action always ends in a redirect, so every call throws. This is the outcome, either way. */
async function run(data: FormData): Promise<string> {
  try {
    await updateSettingsAction(data);
  } catch (error) {
    if (error instanceof RedirectSignal) return error.url;
    throw error;
  }
  throw new Error("updateSettingsAction returned without redirecting");
}

beforeEach(() => {
  vi.clearAllMocks();
  updateCompanySettingsMock.mockResolvedValue(undefined);
});

describe("the service area and trade classification reach the columns they were typed into", () => {
  it("writes the states box to the states column, the counties box to the counties column, and NAICS to its own", async () => {
    const url = await run(
      formData({
        tradeClassification: "238160, 238170",
        serviceAreaStates: "tx, ok",
        serviceAreaCounties: "TX:Bell, TX:Coryell",
      }),
    );

    expect(url).toBe("/settings/company");
    expect(updateCompanySettingsMock).toHaveBeenCalledTimes(1);
    const params = updateCompanySettingsMock.mock.calls[0]![1] as Record<string, unknown>;
    // Named separately rather than in one object match: a transposition is
    // exactly what this is here to catch, and `toMatchObject` on a whole
    // object reads the same whichever way round the two arrays are.
    expect(params.serviceAreaStates, "the states box must write the STATES column").toEqual(["TX", "OK"]);
    expect(params.serviceAreaCounties, "the counties box must write the COUNTIES column").toEqual([
      "TX:Bell",
      "TX:Coryell",
    ]);
    expect(params.tradeClassificationCodes).toEqual(["238160", "238170"]);
  });

  it("stores nothing rather than an empty list when a box is left blank", async () => {
    // `0055` made `'{}'` a constraint violation for all three columns, and
    // "not configured yet" is the honest reading of an empty box.
    await run(formData());
    const params = updateCompanySettingsMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(params.serviceAreaStates).toBeNull();
    expect(params.serviceAreaCounties).toBeNull();
    expect(params.tradeClassificationCodes).toBeNull();
  });

  it("saves at all when the deposit and tax boxes are empty, which is how they arrive on a new company", async () => {
    // The whole form used to die here. `<input type="number">` submits "" when
    // it has no value, `optionalNonNegativeNumber`'s `.optional()` was outside
    // its preprocess pipe, and the coercion produced NaN — so a company that
    // had never set a deposit value could not save its trade classification or
    // its service area either, and the only thing it was told was "Check the
    // highlighted fields and try again."
    const url = await run(formData({ depositValue: "", taxRatePercent: "", tradeClassification: "238160" }));

    expect(url, "an empty deposit box must not block the save").toBe("/settings/company");
    const params = updateCompanySettingsMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(params.depositValue).toBeNull();
    expect(params.taxRateBps).toBeNull();
    expect(params.tradeClassificationCodes).toEqual(["238160"]);
  });

  it("still converts a deposit and a tax rate to their stored units when they ARE given", async () => {
    // data-model.md: flat -> integer cents, percent -> basis points, and the
    // form submits one box whose unit follows `depositType`.
    await run(formData({ depositType: "percent", depositValue: "12.5", taxRatePercent: "8.25" }));
    const params = updateCompanySettingsMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(params.depositType).toBe("percent");
    expect(params.depositValue).toBe(1250);
    expect(params.taxRateBps).toBe(825);
  });

  it("refuses a state that is not a state, and the message names the entry", async () => {
    // `TZ` is not a typo the database would catch: it stores cleanly, matches
    // nothing for ever, and leaves a contractor staring at a blank
    // opportunities page wondering what they did wrong.
    const url = await run(formData({ serviceAreaStates: "TX, TZ" }));

    expect(updateCompanySettingsMock).not.toHaveBeenCalled();
    expect(url.startsWith("/settings/company?error=")).toBe(true);
    expect(decodeURIComponent(url)).toContain("TZ");
  });

  it("refuses a county with no state prefix, and the message names the entry", async () => {
    const url = await run(formData({ serviceAreaCounties: "Bell" }));

    expect(updateCompanySettingsMock).not.toHaveBeenCalled();
    expect(decodeURIComponent(url)).toContain("Bell");
  });

  it("keeps writing the settings it already wrote, so the three new fields did not displace anything", async () => {
    await run(formData({ name: "Roof Co", proposalExpiryDays: "21", signVerificationMode: "otp_email" }));
    const params = updateCompanySettingsMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(params.name).toBe("Roof Co");
    expect(params.proposalExpiryDays).toBe(21);
    expect(params.signVerificationMode).toBe("otp_email");
  });
});
