import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  CampaignPlantingSite,
  PlantingSitesStats,
} from "@/services/campaign-geolocation.service";

vi.mock("@/components/modules/campaign/geolocation/PlantingSitesMap", () => ({
  PlantingSitesMap: ({
    sites,
    selectedSiteId,
    onSiteSelect,
  }: {
    sites: CampaignPlantingSite[];
    selectedSiteId?: string;
    onSiteSelect?: (siteId: string) => void;
  }) => (
    <div data-testid="planting-map" data-sites={sites.map((site) => site.id).join(",")}>
      {sites.map((site) => (
        <button
          key={site.id}
          type="button"
          aria-label={`Map select ${site.campaignName}`}
          data-selected={site.id === selectedSiteId}
          onClick={() => onSiteSelect?.(site.id)}
        >
          {site.campaignName}
        </button>
      ))}
    </div>
  ),
}));

import PlantingSitesPage from "./page";

const sites: CampaignPlantingSite[] = [
  {
    id: "camp-1:site-0",
    campaignId: "camp-1",
    campaignName: "Amazon Restore",
    latitude: -3.4,
    longitude: -62.2,
    treeCount: 500,
    species: ["Mahogany"],
    status: "ACTIVE",
    region: "South America",
    location: "Manaus",
    raisedAmount: "1000",
    goalAmount: "2000",
  },
  {
    id: "camp-2:site-0",
    campaignId: "camp-2",
    campaignName: "Kenya Coast",
    latitude: -4,
    longitude: 39.6,
    treeCount: 300,
    species: ["Mangrove"],
    status: "ACTIVE",
    region: "Africa",
    location: "Mombasa",
    raisedAmount: "500",
    goalAmount: "1500",
  },
];

const stats: PlantingSitesStats = {
  totalSites: 2,
  totalCampaigns: 2,
  totalTrees: 800,
  speciesCounts: [
    { species: "Mahogany", count: 500 },
    { species: "Mangrove", count: 300 },
  ],
  regions: [
    { region: "South America", count: 1 },
    { region: "Africa", count: 1 },
  ],
};

describe("PlantingSitesPage", () => {
  beforeEach(() => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: sites, stats }),
    })) as unknown as typeof fetch;
  });

  it("applies the same filters to the map and the table", async () => {
    render(<PlantingSitesPage />);
    await waitFor(() => expect(screen.getByRole("table")).toBeTruthy());

    expect(screen.getByTestId("planting-map").getAttribute("data-sites")).toBe(
      "camp-1:site-0,camp-2:site-0",
    );

    fireEvent.change(screen.getByLabelText("Species"), {
      target: { value: "Mangrove" },
    });

    await waitFor(() => {
      expect(screen.getByTestId("planting-map").getAttribute("data-sites")).toBe(
        "camp-2:site-0",
      );
    });
    expect(screen.queryByRole("link", { name: "Amazon Restore" })).toBeNull();
    expect(screen.getByRole("link", { name: "Kenya Coast" })).toBeTruthy();
    expect(screen.getByText("Showing 1 of 2 planting sites.")).toBeTruthy();
  });

  it("restores focus to the selected table control after map selection", async () => {
    render(<PlantingSitesPage />);
    await waitFor(() => expect(screen.getByRole("table")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Map select Amazon Restore" }));

    const tableButton = screen.getByRole("button", {
      name: "Select Amazon Restore planting site",
    });
    await waitFor(() => expect(document.activeElement).toBe(tableButton));
    expect(tableButton.getAttribute("aria-pressed")).toBe("true");
  });

  it("unmounts the map in table-only mode", async () => {
    render(<PlantingSitesPage />);
    await waitFor(() => expect(screen.getByTestId("planting-map")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Table" }));

    expect(screen.queryByTestId("planting-map")).toBeNull();
    expect(screen.getByRole("table", { name: "Campaign planting sites" })).toBeTruthy();
  });
});
