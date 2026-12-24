import { describe, expect, it } from "vite-plus/test";
import type { GenericRow } from "../../lib/api";
import {
  noServiceLabel,
  projectServiceIds,
  serviceIsBillable,
  servicesForProject,
  timeByService,
} from "./project-services";

const services = [{ sourceId: "1" }, { sourceId: "2" }, { sourceId: "3" }];

it("a service is billable unless it's set to Non-Billable", () => {
  const list = [
    { sourceId: "1", billable: false },
    { sourceId: "2", billable: true },
    { sourceId: "3", billable: null },
  ];
  expect(["1", "2", "3", ""].map((id) => serviceIsBillable(list, id))).toEqual([
    false,
    true,
    true,
    true,
  ]);
  expect(serviceIsBillable(undefined, "1")).toBe(true);
});

describe("projectServiceIds", () => {
  it("reads project_services rows and the raw services list", () => {
    expect(
      projectServiceIds({
        services: [{ serviceSourceId: "1" }, { serviceSourceId: "9", visState: 1 }],
        rawJson: { services: [{ id: 2 }, { id: 1 }] },
      }),
    ).toEqual(["1", "2"]);
    expect(projectServiceIds({ services: [], rawJson: {} })).toEqual([]);
    expect(projectServiceIds(null)).toEqual([]);
  });
});

describe("servicesForProject", () => {
  it("offers only the project's services, keeping the entry's own", () => {
    const project = { services: [{ serviceSourceId: "2" }] };
    expect(servicesForProject(services, project).map((s) => s.sourceId)).toEqual(["2"]);
    expect(servicesForProject(services, project, "3").map((s) => s.sourceId)).toEqual(["2", "3"]);
  });

  it("offers every service when the project has none picked, or no project is chosen", () => {
    expect(servicesForProject(services, { services: [] })).toHaveLength(3);
    expect(servicesForProject(services, undefined)).toHaveLength(3);
  });
});

describe("noServiceLabel", () => {
  it("says there are no services only once they have loaded", () => {
    expect(noServiceLabel({ data: undefined, isError: false })).toBe("Loading services…");
    expect(noServiceLabel({ data: undefined, isError: true })).toBe("Couldn't load services");
    expect(noServiceLabel({ data: [], isError: false })).toBe("No services yet");
    expect(noServiceLabel({ data: services, isError: false })).toBe("No service");
    // A refresh that fails keeps the services already listed.
    expect(noServiceLabel({ data: services, isError: true })).toBe("No service");
  });
});

describe("timeByService", () => {
  it("adds logged and unbilled time per service", () => {
    const e = (serviceSourceId: string | null, duration: number, billable = true, billed = false) =>
      ({ serviceSourceId, duration, billable, billed }) as unknown as GenericRow;
    const map = timeByService([
      e("1", 3600),
      e("1", 1800, true, true),
      e("1", 900, false),
      e(null, 600),
    ]);
    expect(map.get("1")).toEqual({ loggedSeconds: 6300, unbilledSeconds: 3600, entries: 3 });
    expect(map.get("")).toEqual({ loggedSeconds: 600, unbilledSeconds: 600, entries: 1 });
  });
});
