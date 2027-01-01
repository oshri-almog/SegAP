// The pictures of pictures.sh: node pictures.mjs <address of the pretend Pi> <folder> <version>
import puppeteer from "puppeteer-core";

const [, , URL, OUT, VERSION] = process.argv;
const PASSWORD = "an-example-password";
const browser = await puppeteer.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox", "--force-color-profile=srgb"] });
const page = await browser.newPage();
const problems = [];
page.on("pageerror", (e) => problems.push(String(e)));
await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }, { name: "prefers-reduced-motion", value: "reduce" }]);

const WIDE = { width: 1060, height: 700, deviceScaleFactor: 1.5 };
const NARROW = { width: 480, height: 700, deviceScaleFactor: 1.5 };
const PHONE = { width: 390, height: 780, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const rest = (ms = 500) => new Promise((r) => setTimeout(r, ms));
const open = async (scenario, path = "", size = WIDE) => {
  await page.setViewport(size);
  await page.goto(`${URL}/mock?scenario=${scenario}${path ? `&page=${path}` : ""}`, { waitUntil: "networkidle0" });
  await rest();
};
/** Something with this name: a button, a link, a field. */
const find = (name) => page.waitForSelector(`::-p-aria(${name})`, { timeout: 8000 });
const click = async (name) => {
  await (await find(name)).click();
  await rest();
};
const type = async (label, text) => (await find(label)).type(text);
/** The page as far as it goes, or its first [height] pixels. */
const shot = async (name, height) => {
  await page.evaluate((version) => {
    document.activeElement?.blur();
    // the pretend Pi's versions are made up: the manual shows the real one, and a next one
    const next = version.replace(/\d+(?=-)/, (n) => String(Number(n) + 1));
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) n.data = n.data.replace("1.0.1-1", version).replace("1.1.0-1", next);
  }, VERSION);
  const view = page.viewport();
  const full = await page.evaluate(() => document.documentElement.scrollHeight);
  await page.setViewport({ ...view, height: Math.min(height ?? full, Math.max(full, 300)) });
  await rest(300);
  await page.screenshot({ path: `${OUT}/linux-${name}.png` });
  await page.setViewport(view);
  console.log("ok  ", name);
};

// the first visit, from the code to the Wi-Fi
await open("new", "", NARROW);
await type("Setup code", "1234-5678");
await type("New password", PASSWORD);
await type("The password again", PASSWORD);
await shot("setup", 640);
await page.setViewport({ ...WIDE, width: 900 });
await click("Set the password");
await find("Next");
await rest(1500);
await shot("first-country", 420);
await click("Next");
await shot("first-radio", 620);
await click("Next");
await shot("first-name", 760);
await click("Start the Wi-Fi");
await find("Done");
await rest(1000);
await shot("first-done", 520);

await open("manual", "status");
await shot("status", 900);
await open("manual", "devices", { ...WIDE, width: 1280 });
await shot("devices", 760);
await open("manual", "networks");
await shot("networks", 620);
await click("Password and QR code of Guests");
await rest(700);
await shot("join", 680);
await open("manual", "networks");
await (await page.$$("[aria-label=Edit]"))[1].click();
await rest(900);
await shot("network-editor", 980);
await open("manual", "wifi");
await shot("wifi", 1250);
await open("manual", "usb");
await shot("usb", 900);
await open("usbport", "usb");
await shot("usb-port", 900);
await open("manual", "system");
await click("Look for updates");
await rest(800);
await shot("system", 1050);
await open("manual", "logs");
await shot("logs", 560);
await open("manual", "status", PHONE);
await shot("phone", 780);

await browser.close();
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
process.exit(0);
