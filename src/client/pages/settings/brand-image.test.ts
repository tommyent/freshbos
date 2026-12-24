import { describe, expect, it } from "vite-plus/test";
import { bannerCrop } from "./brand-image";

describe("bannerCrop", () => {
  it("keeps the middle of a picture in the banner's shape, no larger than a page needs", () => {
    const photo = bannerCrop(3000, 2000);
    expect(photo.to).toEqual({ width: 1632, height: 380 });
    expect(photo.from.width).toBe(3000);
    expect(photo.from.y + photo.from.height / 2).toBeCloseTo(1000);
    const strip = bannerCrop(4000, 380);
    expect(strip.from).toMatchObject({ y: 0, height: 380 });
    expect(strip.from.x + strip.from.width / 2).toBeCloseTo(2000);
    // A small picture isn't enlarged.
    expect(bannerCrop(816, 816).to).toEqual({ width: 816, height: 190 });
  });
});
