import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { scannerSafeLink } from "../scannerSafeLink.ts";

const action = (redirect: string) =>
  `https://auth.enrops.com/auth/v1/verify?token=abc&type=magiclink&redirect_to=${encodeURIComponent(redirect)}`;

Deno.test("links to our sign-in page on the checked redirect's site", () => {
  assertEquals(
    scannerSafeLink(action("https://enrops.com/partner"), "HASH", "magiclink"),
    "https://enrops.com/auth/continue?token_hash=HASH&type=magiclink&next=%2Fpartner",
  );
  assertEquals(
    scannerSafeLink(action("https://enrops.com/j2s/dashboard?tab=1"), "H", "magiclink"),
    "https://enrops.com/auth/continue?token_hash=H&type=magiclink&next=%2Fj2s%2Fdashboard%3Ftab%3D1",
  );
});

Deno.test("falls back (null) when it can't be sure", () => {
  assertEquals(scannerSafeLink(null, "H", "magiclink"), null);
  assertEquals(scannerSafeLink(action("https://enrops.com/"), null, "magiclink"), null);
  assertEquals(scannerSafeLink("https://auth.enrops.com/auth/v1/verify?token=abc", "H", "magiclink"), null);
  assertEquals(scannerSafeLink(action("javascript:alert(1)"), "H", "magiclink"), null);
  assertEquals(scannerSafeLink(action("http://enrops.com/"), "H", "magiclink"), null);
  assertEquals(scannerSafeLink(action("https://enrops.com/"), "H", "sms"), null);
});

Deno.test("a first-time person's signup token keeps its type; a fragment survives", () => {
  assertEquals(
    scannerSafeLink(action("https://enrops.com/partner#docs"), "H", "signup"),
    "https://enrops.com/auth/continue?token_hash=H&type=signup&next=%2Fpartner%23docs",
  );
});

Deno.test("local development still works", () => {
  assertEquals(
    scannerSafeLink(action("http://localhost:5173/partner"), "H", "magiclink"),
    "http://localhost:5173/auth/continue?token_hash=H&type=magiclink&next=%2Fpartner",
  );
});
