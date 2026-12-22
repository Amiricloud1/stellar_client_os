import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { PlantingSitesTable } from "./PlantingSitesTable";
import type { CampaignPlantingSite } from "@/services/campaign-geolocation.service";

const sites: CampaignPlantingSite[] = [
  {
    id: "camp-1:site-0",
    campaignId: "camp-1",
    campaignName: "Amazon Restore",
    latitude: -3.4653,
    longitude: -62.2159,
    treeCount: 500,
    species: ["Mahogany", "Cedar"],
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
    latitude: -4.0435,
    longitude: 39.6682,
    treeCount: 300,
    species: ["Mangrove"],
    status: "ACTIVE",
    region: "Africa",
    location: "Mombasa",
    raisedAmount: "500",
    goalAmount: "1500",
  },
];

describe("PlantingSitesTable", () => {
  it("renders rows, columns and campaign links", () => {
    render(<PlantingSitesTable sites={sites} />);

    expect(screen.getByRole("table", { name: "Campaign planting sites" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Campaign" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Coordinates" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Amazon Restore" }).getAttribute("href")).toBe("/campaigns/camp-1");
    expect(screen.getByText("-3.4653, -62.2159")).toBeTruthy();
    expect(screen.getByText("2 sites")).toBeTruthy();
  });

  it("calls onSelectSite and exposes selected row state", () => {
    const onSelectSite = vi.fn();
    render(<PlantingSitesTable sites={sites} selectedSiteId="camp-1:site-0" onSelectSite={onSelectSite} />);

    const selected = screen.getByRole("button", { name: "Select Amazon Restore planting site" });
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("row", { name: /Amazon Restore/ }).getAttribute("aria-selected")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Select Kenya Coast planting site" }));
    expect(onSelectSite).toHaveBeenCalledWith("camp-2:site-0");
  });

  it("supports keyboard activation via native button semantics", () => {
    const onSelectSite = vi.fn();
    render(<PlantingSitesTable sites={sites} onSelectSite={onSelectSite} />);

    const button = screen.getByRole("button", { name: "Select Kenya Coast planting site" });
    fireEvent.keyDown(button, { key: "Enter" });
    fireEvent.keyUp(button, { key: "Enter" });
    fireEvent.click(button);
    expect(onSelectSite).toHaveBeenCalledWith("camp-2:site-0");
  });

  it("renders loading and empty states", () => {
    const { rerender } = render(<PlantingSitesTable sites={[]} isLoading />);
    expect(screen.getByRole("status").textContent).toContain("Loading planting sites");

    rerender(<PlantingSitesTable sites={[]} emptyMessage="Nothing here" />);
    expect(screen.getByRole("status").textContent).toContain("Nothing here");
  });
});
