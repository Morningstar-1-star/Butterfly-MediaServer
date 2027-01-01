import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyEmbedHost,
  extractPackedBlocks,
  extractSourcesFromPlayerText,
  extractStreamTapePath,
  isFreeFeatureButtonLabel,
  normalizePublicMediaUrl,
  normalizeVidHideEmbedUrl,
  parseDurationSeconds,
  parseMasterPlaylistQuality,
  publicStreamType,
  qualityLabelFromText,
  rankSextbButton,
  sanitizeUrlForLog,
  unpackDeanEdwards
} from "../lib/sextb-helpers.js";

test("unpackDeanEdwards unpacks VidHide/StreamHG links with escaped quotes", () => {
  const packed = `eval(function(p,a,c,k,e,d){while(c--)if(k[c])p=p.replace(new RegExp('\\\\b'+c.toString(a)+'\\\\b','g'),k[c]);return p}('0 1={\\'2\\':\\'3://4.5/6/7.8\\'};',9,9,'var|links|hls2|https|audinifer|com|stream|master|m3u8'.split('|'),0,{}))`;
  const unpacked = extractPackedBlocks(packed);
  assert.match(unpacked, /'hls2':'https:\/\/audinifer\.com\/stream\/master\.m3u8'/);
  const sources = extractSourcesFromPlayerText(unpacked, "https://audinifer.com/v/abc123");
  assert.equal(sources.length, 1);
  assert.equal(sources[0].link, "https://audinifer.com/stream/master.m3u8");
  assert.equal(sources[0].type, "m3u8");
});

test("unpackDeanEdwards unpacks multiple packed scripts in one document", () => {
  const block1 = `eval(function(p,a,c,k,e,d){return p}('0="1";',2,2,'a|foo'.split('|'),0,{}))`;
  const block2 = `eval(function(p,a,c,k,e,d){return p}('0 1={"2":"3://4.5/6/7.8"};',9,9,'var|links|hls4|https|flaswish|com|hls|index|m3u8'.split('|'),0,{}))`;
  const unpacked = unpackDeanEdwards(`${block1}\n<script>${block2}</script>`);
  assert.match(unpacked, /a="foo"/);
  assert.match(unpacked, /"hls4":"https:\/\/flaswish\.com\/hls\/index\.m3u8"/);
});

test("extractSourcesFromPlayerText handles hls4/hls2/hls3, relative /stream/ paths, and filters previews", () => {
  const script = `
    var links = {
      "hls3": "https://cdn.example.com/trailer/preview.m3u8",
      "hls2": "/stream/abc/master.m3u8?t=1&amp;e=2",
      "hls4": "https://edge.example.com\\/u\\/vid\\/playlist.txt?sig=xyz"
    };
  `;
  const sources = extractSourcesFromPlayerText(script, "https://audinifer.com/v/xyz");
  assert.equal(sources.length, 2);
  assert.equal(sources[0].link, "https://edge.example.com/u/vid/playlist.txt?sig=xyz");
  assert.equal(sources[0].type, "m3u8");
  assert.equal(sources[1].link, "https://audinifer.com/stream/abc/master.m3u8?t=1&e=2");
  assert.equal(sources[1].type, "m3u8");
});

test("extractSourcesFromPlayerText rejects non-media and SSRF URLs", () => {
  const script = `
    var links = {
      "hls2": "http://127.0.0.1:8080/secret.m3u8",
      "hls4": "https://cdn.example.com/poster.jpg"
    };
  `;
  assert.deepEqual(extractSourcesFromPlayerText(script, "https://audinifer.com/v/xyz"), []);
  assert.equal(normalizePublicMediaUrl("http://localhost/video.mp4", "https://example.com/"), "");
  assert.equal(publicStreamType("https://example.com/opaque-token"), "");
  assert.equal(publicStreamType("https://example.com/video.mpd"), "mpd");
});

test("parseMasterPlaylistQuality picks highest resolution variant and reports truthful quality", () => {
  const master = [
    "#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360",
    "360/index.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=4200000,RESOLUTION=1280x720",
    "720/index.m3u8"
  ].join("\n");
  const parsed = parseMasterPlaylistQuality(master, "https://cdn.example.com/v/master.m3u8");
  assert.equal(parsed.quality, "720p");
  assert.equal(parsed.maxWidth, 1280);
  assert.equal(parsed.maxHeight, 720);
  assert.equal(parsed.bestVariantUrl, "https://cdn.example.com/v/720/index.m3u8");
});

test("parseDurationSeconds parses HH:MM:SS, MM:SS, labels, and ISO-8601 durations", () => {
  assert.equal(parseDurationSeconds("2:31:01"), 9061);
  assert.equal(parseDurationSeconds("02:05"), 125);
  assert.equal(parseDurationSeconds("PT2H31M1S"), 9061);
  assert.equal(parseDurationSeconds("125 min"), 7500);
  assert.equal(parseDurationSeconds("1h 20m"), 4800);
  assert.equal(parseDurationSeconds(""), null);
});

test("rankSextbButton and isFreeFeatureButtonLabel handle numbered labels and filter VIP/trailers", () => {
  assert.ok(rankSextbButton("ST1") < rankSextbButton("SW1"));
  assert.ok(rankSextbButton("SW1") < rankSextbButton("DD1"));
  assert.ok(rankSextbButton("DD1") < rankSextbButton("FL2"));
  assert.ok(rankSextbButton("FL2") < rankSextbButton("F4HD"));
  assert.equal(isFreeFeatureButtonLabel("VIP 1"), false);
  assert.equal(isFreeFeatureButtonLabel("Trailer"), false);
  assert.equal(isFreeFeatureButtonLabel("SW1"), true);
});

test("host classification, VidHide path normalization, StreamTape parser, and log sanitization", () => {
  assert.equal(normalizeVidHideEmbedUrl("https://audinifer.com/file/abc123?x=1"), "https://audinifer.com/v/abc123?x=1");
  assert.deepEqual(classifyEmbedHost("https://audinifer.com/v/abc"), { kind: "vidhide", label: "VidHide/StreamHG" });
  assert.deepEqual(classifyEmbedHost("https://flaswish.com/e/abc"), { kind: "streamwish", label: "Flaswish" });
  assert.deepEqual(classifyEmbedHost("https://2vgrzhtc.f4splay.vip/e/abc"), { kind: "f4", label: "F4" });
  assert.equal(
    extractStreamTapePath(`document.getElementById('robotlink').innerHTML = '//streamtape.com/get_video' + ('xxxx?id=abc&expires=1').substring(4)`),
    "https://streamtape.com/get_video?id=abc&expires=1&stream=1"
  );
  assert.equal(sanitizeUrlForLog("https://cdn.example.com/u/tok/playlist.txt?sig=secret"), "https://cdn.example.com/u/tok/playlist.txt");
  assert.equal(qualityLabelFromText("1280x720"), "720p");
});
