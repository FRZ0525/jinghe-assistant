
(function () {
  "use strict";

  const glyph = { scale: 3, psm: 7 };
  const ratioGlyph = { ...glyph, whitelist: "0123456789/" };
  const challengeColumns = [0.480, 0.576, 0.671, 0.776];
  const accountQuotaColumns = [0.383, ...challengeColumns];
  const mobileChallengeColumns = [0.482, 0.569, 0.655, 0.750];
  const mobileAccountQuotaColumns = [0.394, ...mobileChallengeColumns];
  const recentLogin = /最近登录\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}/u;
  const alternateNameReads = [
    [/^server-name-\d+-\d+$/, { psm: 8, threshold: 124 }],
    [/^name-\d+$/, { scale: 1.5 }],
    [/^role-\d+$/, { scale: 1.5, threshold: 145 }],
  ];

  async function openImage(file) {
    if (typeof window.createImageBitmap === "function") {
      try {
        const bitmap = await window.createImageBitmap(file);
        return { image: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
      } catch {
        // Some mobile image codecs are only supported by the image element.
      }
    }
    const url = URL.createObjectURL(file);
    try {
      const image = await new Promise((resolve, reject) => {
        const element = new Image();
        element.onload = () => resolve(element);
        element.onerror = () => reject(new Error("无法读取截图。"));
        element.src = url;
      });
      return { image, width: image.naturalWidth, height: image.naturalHeight, release: () => URL.revokeObjectURL(url) };
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    }
  }

  function marginSize(size, matches, reverse) {
    const limit = Math.floor(size * 0.49);
    let count = 0;
    while (count < limit && matches(reverse ? size - count - 1 : count)) count += 1;
    return count >= 3 && count < limit ? count : 0;
  }

  function frameInsets(pixels, size, sampleOffsets) {
    const blackLine = (line) => sampleOffsets(line).every((offset) => (
      pixels[offset + 3] < 20
      || Math.max(pixels[offset], pixels[offset + 1], pixels[offset + 2]) <= 8
    ));
    const black = [marginSize(size, blackLine, false), marginSize(size, blackLine, true)];
    const first = sampleOffsets(0)[0];
    const red = pixels[first];
    const green = pixels[first + 1];
    const blue = pixels[first + 2];
    const lowest = Math.min(red, green, blue);
    const highest = Math.max(red, green, blue);
    let insets = black;
    // Crop nonblack backgrounds only when two substantial, matching neutral bands enclose the image.
    if (highest - lowest <= 8 && (highest <= 65 || lowest >= 235) && pixels[first + 3] >= 250) {
      const neutralLine = (line) => sampleOffsets(line).every((offset) => (
        pixels[offset + 3] >= 250
        && Math.abs(pixels[offset] - red) <= 6
        && Math.abs(pixels[offset + 1] - green) <= 6
        && Math.abs(pixels[offset + 2] - blue) <= 6
      ));
      const neutral = [marginSize(size, neutralLine, false), marginSize(size, neutralLine, true)];
      const minimumBand = Math.max(4, Math.ceil(size * 0.025));
      if (neutral.every((count) => count >= minimumBand)) insets = neutral;
    }
    return size - insets[0] - insets[1] >= Math.max(16, Math.ceil(size * 0.15)) ? insets : [0, 0];
  }

  function contentRectangle(pixels, width, height) {
    const columns = Array.from({ length: 11 }, (_, index) => Math.floor((index + 1) * width / 12));
    const rows = Array.from({ length: 11 }, (_, index) => Math.floor((index + 1) * height / 12));
    const [top, bottom] = frameInsets(pixels, height, (y) => columns.map((x) => (y * width + x) * 4));
    const [left, right] = frameInsets(pixels, width, (x) => rows.map((y) => (y * width + x) * 4));
    return { left, top, width: width - left - right, height: height - top - bottom };
  }

  function drawOrientation(canvas, source, width, height, { turns, mirrored }) {
    canvas.width = turns % 2 ? height : width;
    canvas.height = turns % 2 ? width : height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.translate(canvas.width / 2, canvas.height / 2);
    if (mirrored) context.scale(-1, 1);
    context.rotate(turns * Math.PI / 2);
    context.drawImage(source, -width / 2, -height / 2, width, height);
    return context;
  }

  function sampleCoverage(pixel, box, matches) {
    const [left, top, right, bottom] = box;
    let count = 0;
    for (let row = 0; row < 26; row += 1) {
      for (let column = 0; column < 45; column += 1) {
        if (matches(...pixel(left + (right - left) * (column + 0.5) / 45,
          top + (bottom - top) * (row + 0.5) / 26))) count += 1;
      }
    }
    return count / (45 * 26);
  }

  function challengeOrientationScore(pixel, aspect) {
    let matchedRows = 0;
    const wide = aspect >= 1.85;
    const start = Math.round(320 * (wide ? 0.66 : 0.635));
    const end = Math.round(320 * (wide ? 0.81 : 0.682));
    const middleRed = (x, y) => [x, x + 0.03, x + 0.06].map((point) => pixel(point, y)[0]).sort((a, b) => a - b)[1];
    for (let row = start; row < end; row += 1) {
      const y = row / 320;
      let blueSamples = 0;
      for (let column = 0; column < 13; column += 1) {
        const [r, g, b] = pixel(0.229 + 0.048 * column, y);
        if (b >= 170 && b - r >= 45 && b - g >= 37 && r >= 42) blueSamples += 1;
      }
      if (blueSamples >= 11 && middleRed(0.705, y) - middleRed(0.255, y) >= 22) matchedRows += 1;
    }
    return matchedRows >= 4 ? 1 : 0;
  }

  function hasAccountCloseMark(pixel, aspect) {
    const [left, top, right, bottom] = aspect >= 1.85
      ? [0.67, 0.079, 0.788, 0.163] : [0.637, 0.195, 0.704, 0.272];
    const gray = (color) => Math.min(...color) >= 100 && Math.min(...color) <= 226
      && Math.max(...color) - Math.min(...color) < 24;
    const white = (color) => Math.min(...color) >= 238;
    const width = 840;
    const height = Math.round(width / aspect);
    for (let row = Math.round(top * height); row < Math.round(bottom * height); row += 1) {
      for (let column = Math.round(left * width); column < Math.round(right * width); column += 1) {
        const x = column / width;
        const y = row / height;
        if (!gray(pixel(x, y))) continue;
        for (const radius of [3, 4, 5]) {
          const dx = radius / width;
          const dy = radius / height;
          const cardinal = [pixel(x + dx, y), pixel(x - dx, y), pixel(x, y + dy), pixel(x, y - dy)];
          if (!cardinal.every(white)) continue;
          const diagonals = [pixel(x + dx, y + dy), pixel(x - dx, y + dy), pixel(x + dx, y - dy), pixel(x - dx, y - dy)];
          if (diagonals.filter(gray).length >= 3) return true;
        }
      }
    }
    return false;
  }

  function orientationScore(kind, pixels, stride, rectangle) {
    const aspect = rectangle.width / rectangle.height;
    if (aspect < 1.12) return 0;
    const pixel = (x, y) => {
      const offset = ((rectangle.top + Math.round(y * (rectangle.height - 1))) * stride
        + rectangle.left + Math.round(x * (rectangle.width - 1))) * 4;
      return [pixels[offset], pixels[offset + 1], pixels[offset + 2]];
    };
    if (kind === "roles") {
      // The blue enter-game button is near the bottom-right of both layouts.
      return sampleCoverage(pixel, [0.755, 0.765, 0.958, 0.885],
        (r, g, b) => r < 97 && b > 100 && b - r > 67 && b - g > 46);
    }
    if (kind === "raids") return challengeOrientationScore(pixel, aspect);
    if (kind === "account") return hasAccountCloseMark(pixel, aspect) ? 1 : 0;
    // The navy header and the blue server-type toggle identify different edges.
    const masthead = sampleCoverage(pixel, [0.02, 0.037, 0.92, 0.086],
      (r, g, b) => r < 60 && r <= g + 2 && g < 60 && g < b - 2 && b < 100);
    const toggle = sampleCoverage(pixel, [0.024, 0.119, 0.14, 0.147],
      (r, g, b) => r < 120 && b > 140 && b - r > 60 && b - g > 35);
    return masthead >= 0.65 && toggle >= 0.65 ? 1 : 0;
  }

  function orientationProbes(kind, aspect) {
    if (kind === "roles") {
      return [
        { box: [0.015, 0.006, 0.235, 0.115], label: /角色列表/u },
        { box: [0.74, 0.775, 0.245, 0.135], label: /进入游戏/u },
      ];
    }
    if (kind === "raids") {
      return aspect >= 1.85 ? [
        { box: [0.13, 0.095, 0.21, 0.112], label: /挑战统计/u },
        { box: [0.192, 0.697, 0.203, 0.09], label: /总计/u },
      ] : [
        { box: [0.115, 0.249, 0.19, 0.077], label: /挑战统计/u },
        { box: [0.163, 0.632, 0.17, 0.065], label: /总计/u },
      ];
    }
    if (kind === "account") {
      const accountLabel = /用户中心|切换账号|最近登录\d{4}|(?:添加|删除)账号/u;
      if (aspect >= 1.85) return [
        { box: [0.345, 0.245, 0.248, 0.52], label: accountLabel, psm: 6 },
        { box: [0.445, 0.13, 0.16, 0.115], label: /用户中心|切换账号/u },
      ];
      if (aspect >= 1.12) return [
        { box: [0.398, 0.314, 0.165, 0.045], label: recentLogin },
        { box: [0.363, 0.262, 0.303, 0.44], label: accountLabel, psm: 6 },
      ];
      return [
        { box: [0.19, 0.067, 0.49, 0.7], label: recentLogin, psm: 6 },
        { box: [0.1, 0.07, 0.83, 0.88], label: recentLogin, psm: 6 },
      ];
    }
    return [
      { box: [0.038, 0.039, 0.125, 0.045], label: /服务\p{Script=Han}列表/u },
      { box: [0.012, 0.166, 0.16, 0.064], label: /我的服务器/u },
    ];
  }

  function encodeScreenshot(canvas) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("无法读取截图方向。"));
      }, "image/png");
    });
  }

  async function orientScreenshot(file, kind, progress) {
    const opened = await openImage(file);
    const sample = document.createElement("canvas");
    const sheet = document.createElement("canvas");
    try {
      const scale = Math.min(1, 1600 / Math.max(opened.width, opened.height));
      const width = Math.max(1, Math.round(opened.width * scale));
      const height = Math.max(1, Math.round(opened.height * scale));
      const turns = width >= height ? [0, 2, 1, 3] : [1, 3, 0, 2];
      const directions = turns.flatMap((turn) => [
        { turns: turn, mirrored: false }, { turns: turn, mirrored: true },
      ]);
      const tiles = [];
      const ratings = [];
      let bottom = 0;
      for (const direction of directions) {
        const context = drawOrientation(sample, opened.image, width, height, direction);
        const pixels = context.getImageData(0, 0, sample.width, sample.height).data;
        // Account crops can have white margins that belong to the dialog itself.
        const rectangle = kind === "account"
          ? { left: 0, top: 0, width: sample.width, height: sample.height }
          : contentRectangle(pixels, sample.width, sample.height);
        const aspect = rectangle.width / rectangle.height;
        if (kind !== "account" && aspect < 1) continue;
        ratings.push({ direction, score: orientationScore(kind, pixels, sample.width, rectangle) });
        for (const { box: [x, y, w, h], label, psm = 7 } of orientationProbes(kind, aspect)) {
          const source = [rectangle.left + x * rectangle.width, rectangle.top + y * rectangle.height,
            w * rectangle.width, h * rectangle.height];
          const tileScale = Math.min(2, 540 / source[2], 480 / source[3]);
          const tileWidth = Math.max(1, Math.round(source[2] * tileScale));
          const tileHeight = Math.max(1, Math.round(source[3] * tileScale));
          tiles.push({ direction, label, psm, source, top: bottom + 8, width: tileWidth, height: tileHeight });
          bottom += tileHeight + 16;
        }
      }
      if (!tiles.length) return file;
      ratings.sort((a, b) => b.score - a.score);
      const [best, next] = ratings;
      if (best.score >= 0.28 && best.score - (next?.score ?? 0) >= 0.1) {
        return await applyScreenshotDirection(file, sample, opened, best.direction);
      }
      sheet.width = Math.max(...tiles.map((tile) => tile.width)) + 16;
      sheet.height = bottom;
      const context = sheet.getContext("2d");
      context.fillStyle = "#fff";
      context.fillRect(0, 0, sheet.width, sheet.height);
      let lastDirection;
      for (const tile of tiles) {
        if (tile.direction !== lastDirection) {
          drawOrientation(sample, opened.image, width, height, tile.direction);
          lastDirection = tile.direction;
        }
        context.drawImage(sample, ...tile.source, 8, tile.top, tile.width, tile.height);
      }
      const regions = tiles.map((tile, id) => ({
        id, x: 0, y: (tile.top - 7) / sheet.height,
        width: (tile.width + 16) / sheet.width, height: (tile.height + 14) / sheet.height, psm: tile.psm,
      }));
      let direction;
      await window.JingheOCR.recognize(await encodeScreenshot(sheet), progress, {
        regions,
        stopWhen({ region, text, confidence }) {
          const tile = tiles[region.id];
          const compact = text.normalize("NFKC").replace(/[^\p{L}\p{N}./-]/gu, "");
          if (confidence < 35 || !tile.label.test(compact)) return false;
          direction = tile.direction;
          return true;
        },
      });
      return await applyScreenshotDirection(file, sample, opened, direction);
    } finally {
      sample.width = 0;
      sample.height = 0;
      sheet.width = 0;
      sheet.height = 0;
      opened.release();
    }
  }

  function applyScreenshotDirection(file, canvas, opened, direction) {
    if (!direction || (!direction.turns && !direction.mirrored)) return file;
    drawOrientation(canvas, opened.image, opened.width, opened.height, direction);
    return encodeScreenshot(canvas);
  }

  async function findContent(file, detectChallengeRows = false) {
    const opened = await openImage(file);
    const canvas = document.createElement("canvas");
    try {
      const scale = Math.min(1, 1600 / Math.max(opened.width, opened.height));
      canvas.width = Math.max(1, Math.round(opened.width * scale));
      canvas.height = Math.max(1, Math.round(opened.height * scale));
      const width = canvas.width;
      const height = canvas.height;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) throw new Error("无法检测截图边缘。");
      context.drawImage(opened.image, 0, 0, width, height);
      const pixels = context.getImageData(0, 0, width, height).data;
      const { left, top, width: croppedWidth, height: croppedHeight } = contentRectangle(pixels, width, height);
      const contentWidth = croppedWidth / width;
      const contentHeight = croppedHeight / height;
      const aspect = croppedWidth / croppedHeight;
      const mobileFooter = detectChallengeRows && aspect >= 1.85
        ? findMobileChallengeFooter(pixels, width, left, top, croppedWidth, croppedHeight) : null;
      const mobileChallengeOffset = mobileFooter === null ? null : mobileFooter - 0.733;
      return {
        x: left / width,
        y: top / height,
        width: contentWidth,
        height: contentHeight,
        aspect,
        detailed: contentWidth * opened.width >= 1150 && contentHeight * opened.height >= 900,
        ...(detectChallengeRows ? {
          mobileChallengeOffset,
          challengeRows: findChallengeRows(pixels, width, left, top, croppedWidth, croppedHeight, mobileChallengeOffset),
        } : {}),
      };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
      opened.release();
    }
  }

  function projectRegion(content, region) {
    return {
      ...region,
      x: content.x + region.x * content.width,
      y: content.y + region.y * content.height,
      width: region.width * content.width,
      height: region.height * content.height,
    };
  }

  async function readProjectedRegions(file, progress, regions) {
    const engine = window.JingheOCR;
    if (typeof engine?.recognize !== "function") throw new Error("识别组件尚未准备好。");
    const result = await engine.recognize(file, progress, { regions });
    return new Map(result.map(({ region, text, confidence }) => [region.id, { text, confidence }]));
  }

  function readRegions(file, progress, content, regions) {
    return readProjectedRegions(file, progress, regions.map((region) => projectRegion(content, region)));
  }

  function sourceRegions(content, regions) {
    const byId = new Map(regions.map((region) => [region.id, projectRegion(content, region)]));
    return (...ids) => ids.map((id) => byId.get(id)).filter(Boolean);
  }

  function cleanName(value) {
    const line = typeof value === "string" ? value.trim() : "";
    const name = line.replace(/[\r\n]+/g, " ")
      .replace(/(\p{Script=Han})\s+(?=\p{Script=Han})/gu, "$1");
    return /[\p{L}\p{N}]/u.test(name) ? name : "";
  }

  function readName(value, regionId) {
    const name = cleanName(value);
    return regionId.startsWith("role-") ? name.replace(/^[,，:：\s]+/u, "") : name;
  }

  async function readRoleNames(file, progress, regions) {
    const crops = new Map();
    for (const region of regions) {
      const preset = alternateNameReads.find(([idPattern]) => idPattern.test(region.id));
      if (preset) crops.set(region.id, { ...region, ...preset[1] });
    }
    if (!crops.size) return new Map();
    const readings = await readProjectedRegions(file, progress, [...crops.values()]);
    const names = new Map();
    for (const [id, reading] of readings) {
      const name = readName(reading.text, id);
      if (name && name.length <= 40) names.set(id, name);
    }
    return names;
  }

  function parseDigits(value, maxLength) {
    const reading = typeof value === "string" ? value.normalize("NFKC").replace(/\s/g, "") : "";
    return /^\d+$/.test(reading) && reading.length <= maxLength && Number(reading) > 0 ? reading : "";
  }

  function levelRuns(pixels, width, height, startX, endX) {
    const edge = Math.max(1, Math.round(width * 0.00235));
    const minimum = Math.max(2, Math.round(width * 0.0047));
    const runs = [];
    let start = 0;
    const brightness = (index) => Math.min(pixels[index], pixels[index + 1], pixels[index + 2]);
    for (let y = Math.floor(height * 0.094); y < height * 0.951; y += 1) {
      let count = 0;
      for (let x = Math.floor(width * startX); x < width * endX; x += 1) {
        const index = (y * width + x) * 4;
        const light = brightness(index);
        if (light < 213 || Math.max(pixels[index], pixels[index + 1], pixels[index + 2]) - light > 35) continue;
        if (brightness(index - edge * 4) < 153 || brightness(index + edge * 4) < 153) count += 1;
      }
      if (count >= minimum) {
        start ||= y;
      } else if (start) {
        if (y - start >= height * 0.011 && y - start <= height * 0.033) runs.push(start / height);
        start = 0;
      }
    }
    return runs;
  }

  function roleNameWidth(pixels, width, height, top, selected) {
    const edge = Math.max(1, Math.round(width * 0.00235));
    const gap = Math.max(3, Math.round(width * 0.007));
    const left = Math.floor(width * (selected ? 0.109 : 0.132));
    const right = Math.floor(width * (selected ? 0.227 : 0.253));
    const firstY = Math.floor(height * (top - 0.004));
    const lastY = Math.ceil(height * (top + 0.012));
    const brightness = (index) => Math.min(pixels[index], pixels[index + 1], pixels[index + 2]);
    let end = left;
    for (let x = left; x < right; x += 1) {
      if (x - end >= (end === left ? gap * 2 : gap)) break;
      for (let y = firstY; y < lastY; y += 1) {
        const index = (y * width + x) * 4;
        const light = brightness(index);
        if (light < 170 || Math.max(pixels[index], pixels[index + 1], pixels[index + 2]) - light > 43) continue;
        const dark = Math.min(brightness(index - edge * 4), brightness(index + edge * 4),
          brightness(index - edge * width * 4), brightness(index + edge * width * 4));
        if (light - dark >= 70) {
          end = x;
          break;
        }
      }
    }
    return end - left >= width * 0.01 ? (end - left + edge + 1) / width : 0.095;
  }

  function locateMobileRoleDividers(pixels, width, height) {
    const startY = Math.round(height * 0.128);
    const endY = Math.round(height * 0.934);
    const minimumHeight = Math.round(height * 0.035);
    const maximumHeight = Math.round(height * 0.056);
    const neighbor = Math.max(2, Math.round(width * 0.0015));
    const brightness = (index) => Math.min(pixels[index], pixels[index + 1], pixels[index + 2]);
    const dividers = [];
    for (let x = Math.round(width * 0.146); x < width * 0.176; x += 1) {
      let start = -1;
      for (let y = startY; y <= endY; y += 1) {
        const offset = (y * width + x) * 4;
        const light = brightness(offset);
        const isDivider = y < endY && light >= 193
          && light - Math.max(brightness(offset - neighbor * 4), brightness(offset + neighbor * 4)) >= 62;
        if (isDivider) {
          if (start < 0) start = y;
        } else if (start >= 0) {
          const length = y - start;
          if (length >= minimumHeight && length <= maximumHeight) {
            dividers.push({ top: start / height, mobileDivider: x / width, length });
          }
          start = -1;
        }
      }
    }
    dividers.sort((left, right) => right.length - left.length);
    const rows = [];
    for (const divider of dividers) {
      if (!rows.some((row) => Math.abs(row.top - divider.top) < 0.027)) rows.push(divider);
    }
    const pitch = 0.144;
    const aligned = rows.map((anchor) => rows.filter(({ top }) => {
      const offset = top - anchor.top;
      return Math.abs(offset - Math.round(offset / pitch) * pitch) <= 0.016;
    })).sort((left, right) => right.length - left.length)[0];
    if (!aligned || (aligned.length === 1 && Math.abs(aligned[0].top - 0.173) > 0.022)) return [];
    return aligned.sort((left, right) => left.top - right.top);
  }

  async function locateRoleRows(file, content) {
    const opened = await openImage(file);
    const canvas = document.createElement("canvas");
    try {
      const width = opened.width * content.width;
      const height = opened.height * content.height;
      const wide = (content.aspect ?? width / height) >= 1.85;
      const scale = Math.min(1, (wide ? 2780 : 1600) / Math.max(width, height));
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) return [];
      context.drawImage(opened.image, opened.width * content.x, opened.height * content.y,
        width, height, 0, 0, canvas.width, canvas.height);
      const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
      if (wide) {
        const mobile = locateMobileRoleDividers(data, canvas.width, canvas.height);
        if (mobile.length) return mobile;
      }
      const regular = levelRuns(data, canvas.width, canvas.height, 0.089, 0.123);
      const selected = levelRuns(data, canvas.width, canvas.height, 0.065, 0.101);
      const pitch = 0.0888;
      const tolerance = 0.005;
      let matching = [];
      for (const start of regular) {
        const aligned = regular.filter((y) => {
          const steps = Math.round((y - start) / pitch);
          return Math.abs(y - start - steps * pitch) <= tolerance;
        });
        if (aligned.length > matching.length) matching = aligned;
      }
      if (matching.length < 2) return [];

      const rows = [];
      const offset = matching[0];
      for (let y = offset - Math.floor((offset - 0.094) / pitch) * pitch; y + 0.031 < 0.953; y += pitch) {
        const regularY = matching.find((value) => Math.abs(value - y) <= tolerance);
        const selectedY = selected.find((value) => Math.abs(value - y) <= tolerance);
        if (regularY !== undefined) rows.push({ top: regularY, selected: false });
        else if (selectedY !== undefined) rows.push({ top: selectedY, selected: true });
      }
      return rows.map((row) => ({
        ...row,
        nameWidth: roleNameWidth(data, canvas.width, canvas.height, row.top, row.selected),
      }));
    } finally {
      canvas.width = 0;
      canvas.height = 0;
      opened.release();
    }
  }

  async function readRoles(file, progress, { review = false } = {}) {
    const content = await findContent(file);
    const located = await locateRoleRows(file, content);
    const rows = located.length ? located : Array.from({ length: 9 }, (_, row) => ({
      top: 0.138 + row * 0.0888,
      selected: row === 0,
    }));
    const numeric = { ...glyph, lightText: true, threshold: 177, whitelist: "0123456789" };
    const regions = [];
    for (const [row, { top, selected, nameWidth = 0.095, mobileDivider }] of rows.entries()) {
      if (mobileDivider !== undefined) {
        regions.push(
          { ...glyph, id: "name-" + row, x: mobileDivider + 0.0025, y: top - 0.008, width: 0.136, height: 0.034,
            scale: 1.5, lightText: true, threshold: 165 },
          { ...numeric, id: "level-" + row, x: mobileDivider - 0.038, y: top - 0.005, width: 0.035, height: 0.051 },
          { ...numeric, id: "power-" + row, x: mobileDivider + 0.017, y: top + 0.024, width: 0.081, height: 0.029, scale: 1.5 }
        );
        continue;
      }
      regions.push(
        { ...glyph, id: "name-" + row, x: selected ? 0.109 : 0.132, y: top - 0.006, width: nameWidth, height: 0.024, scale: 2 },
        { ...numeric, id: "level-" + row, x: selected ? 0.067 : 0.089, y: top - 0.003, width: 0.037, height: 0.029 },
        {
          ...numeric, id: "power-" + row, threshold: content.detailed ? 177 : 125,
          x: selected ? 0.124 : 0.1475, y: top + 0.013, width: 0.058, height: 0.018,
        }
      );
    }

    const results = await readRegions(file, progress, content, regions);
    const roles = [];
    const locate = sourceRegions(content, regions);
    for (let row = 0; row < rows.length; row += 1) {
      const nameId = "name-" + row;
      const reading = results.get(nameId);
      const character = readName(reading?.text, nameId);
      const level = parseDigits(results.get("level-" + row)?.text, 3);
      const power = parseDigits(results.get("power-" + row)?.text, 14);
      if (rows[row].mobileDivider !== undefined && !level && !power) continue;
      if (!character && !(review && level && power)) continue;
      const role = { character };
      if (level) role.level = Number(level);
      if (power) role.power = power;
      if (review) {
        role.regions = locate(nameId, "level-" + row, "power-" + row);
        if (Number.isFinite(reading?.confidence)) role.nameConfidence = reading.confidence;
      }
      roles.push(role);
    }
    return roles;
  }

  function nameKey(name) {
    return name.normalize("NFKC").replace(/\s/g, "").toLocaleLowerCase();
  }

  function catalogNames(catalog) {
    if (!Array.isArray(catalog)) return [];
    return Array.from(new Set(catalog.map((entry) => cleanName(typeof entry === "string" ? entry : entry?.name)).filter(Boolean)));
  }

  function oneCharacterOff(left, right) {
    const a = Array.from(left);
    const b = Array.from(right);
    return a.length >= 4 && a.length === b.length && a.filter((character, index) => character !== b[index]).length === 1;
  }

  function resolveRaid(value, catalog) {
    const reading = cleanName(value);
    if (!reading) return "";
    const key = nameKey(reading);
    const exact = catalog.find((name) => nameKey(name) === key);
    if (exact) return exact;
    const near = catalog.filter((name) => oneCharacterOff(key, nameKey(name)));
    return near.length === 1 ? near[0] : reading;
  }

  function parseReading(value) {
    const reading = typeof value === "string" ? value.normalize("NFKC").replace(/\s/g, "") : "";
    const match = reading.match(/^(\d{1,3})\/(\d{1,3})$/);
    if (!match || Number(match[2]) < 1 || Number(match[1]) > Number(match[2])) return "";
    return reading;
  }

  function findMobileChallengeFooter(pixels, stride, left, top, width, height) {
    const bands = [];
    const samples = Array.from({ length: 16 }, (_, index) => left + Math.round(width * (0.215 + index * 0.038)));
    for (let y = Math.ceil(height * 0.66); y <= Math.floor(height * 0.81); y += 1) {
      const blueSamples = samples.filter((x) => {
        const index = ((top + y) * stride + x) * 4;
        const red = pixels[index];
        const green = pixels[index + 1];
        const blue = pixels[index + 2];
        return red >= 60 && red <= 150 && blue >= 190 && blue - red >= 65 && blue - green >= 55;
      }).length;
      if (blueSamples < 12) continue;
      const previous = bands.at(-1);
      if (previous && y - previous.end <= 2) previous.end = y;
      else bands.push({ start: y, end: y });
    }
    const footer = bands.find(({ start, end }) => end - start >= height * 0.018 && end - start <= height * 0.048);
    return footer ? (footer.start + footer.end) / (2 * height) : null;
  }

  function findChallengeRows(pixels, stride, left, top, width, height, mobileOffset) {
    const mobile = mobileOffset !== null;
    const first = Math.ceil(height * (mobile ? 0.252 + mobileOffset : 0.361));
    const last = Math.floor(height * (mobile ? 0.701 + mobileOffset : 0.642));
    const columns = (mobile ? mobileAccountQuotaColumns : accountQuotaColumns).map((center) => [
      left + Math.floor(width * (center - 0.025)),
      left + Math.ceil(width * (center + 0.025)),
    ]);
    const gap = Math.max(2, Math.round(height * 0.003));
    const bands = [];
    for (let y = first; y <= last; y += 1) {
      let matchingColumns = 0;
      for (const [start, end] of columns) {
        let matchingPixels = 0;
        for (let x = start; x < end; x += 1) {
          const offset = ((y + top) * stride + x) * 4;
          const red = pixels[offset];
          const green = pixels[offset + 1];
          const blue = pixels[offset + 2];
          if ((green - red > 35 && green - blue > 10) || (red - green > 40 && red - blue > 20)) {
            matchingPixels += 1;
          }
        }
        if (matchingPixels >= 2) matchingColumns += 1;
      }
      if (matchingColumns < 2) continue;
      const band = bands.at(-1);
      if (band && y - band.end <= gap) band.end = y;
      else bands.push({ start: y, end: y });
    }
    const rows = bands.filter(({ start, end }) => {
      const thickness = (end - start + 1) / height;
      return thickness >= 0.0075 && thickness <= (mobile ? 0.034 : 0.021) && start > first && end < last;
    }).map(({ start, end }) => (start + end) / (2 * height));
    if (rows.length && rows.length <= 4 && rows.every((y, index) => {
      const gap = y - rows[index - 1];
      return index === 0 || (mobile ? gap >= 0.095 && gap <= 0.116 : gap >= 0.060 && gap <= 0.071);
    })) return rows;
    if (mobile) return [];
    return Array.from({ length: 4 }, (_, index) => 0.393 + index * 0.0653);
  }

  async function readChallenges(file, progress, { catalog, includeQuotas = false, review = false } = {}) {
    const content = await findContent(file, true);
    const mobile = content.mobileChallengeOffset !== null;
    const offset = content.mobileChallengeOffset ?? 0;
    const raidColumns = mobile ? mobileChallengeColumns : challengeColumns;
    const totalColumns = mobile ? mobileAccountQuotaColumns : accountQuotaColumns;
    const knownNames = catalogNames(catalog);
    const regions = [];
    for (const [column, center] of raidColumns.entries()) {
      regions.push({
        ...glyph, id: "heading-" + column, x: center - 0.035,
        y: mobile ? 0.211 + offset : 0.335, width: 0.068, height: mobile ? 0.036 : 0.022,
        psm: mobile ? 8 : glyph.psm, scale: mobile ? 1.5 : glyph.scale,
        darkText: true, threshold: mobile ? 135 : 152,
      }, {
        ...glyph, id: "heading-wide-" + column, x: center - 0.036,
        y: mobile ? 0.208 + offset : 0.331, width: 0.072, height: mobile ? 0.041 : 0.028,
        scale: mobile ? 1.5 : column === 2 ? 2.5 : 3,
      });
    }
    for (const [row, centerY] of content.challengeRows.entries()) {
      regions.push({
        ...glyph, id: "role-" + row, x: mobile ? 0.248 : 0.2255,
        y: centerY - (mobile ? 0.038 : 0.0235), width: 0.113, height: mobile ? 0.033 : 0.023, scale: mobile ? 1.5 : 2,
        darkText: true, threshold: 151,
      });
      for (const [column, center] of raidColumns.entries()) {
        regions.push({
          ...ratioGlyph, id: "ratio-" + row + "-" + column,
          x: center - 0.021,
          y: centerY - (mobile ? 0.019 : 0.013),
          width: 0.041, height: mobile ? 0.038 : 0.026, scale: mobile ? 2 : ratioGlyph.scale,
        });
      }
    }
    if (includeQuotas) {
      const footer = { ...glyph, x: mobile ? 0.236 : 0.220, y: mobile ? 0.716 + offset : 0.647,
        width: 0.057, height: mobile ? 0.034 : 0.020, scale: mobile ? 2 : glyph.scale };
      regions.push({ ...footer, id: "quota-label", lightText: true, threshold: 165 });
      regions.push({ ...footer, id: "quota-label-raw" });
      for (const [column, center] of totalColumns.entries()) {
        const width = column === 0 ? 0.070 : 0.052;
        regions.push({
          ...ratioGlyph, id: "quota-" + column, x: center - width / 2, y: footer.y, width, height: footer.height, scale: footer.scale,
          lightText: true, threshold: content.detailed ? 172 : 158,
        });
      }
    }
    const results = await readRegions(file, progress, content, regions);
    const headings = raidColumns.map((_, column) => {
      const readings = ["heading-wide-", "heading-"].map((prefix) => {
        const text = cleanName(results.get(prefix + column)?.text);
        return mobile ? text.replace(/^["“”\s]+|["“”\s]+$/gu, "") : text;
      }).filter(Boolean);
      const exact = knownNames.find((name) => readings.some((reading) => nameKey(reading) === nameKey(name)));
      if (exact) return exact;
      if (review && readings.length === 2 && nameKey(readings[0]) !== nameKey(readings[1])) {
        const [wide, narrow] = readings.map((reading) => resolveRaid(reading, knownNames));
        if (wide === narrow) return wide;
      }
      const reading = readings.find((value) => /^[\p{Script=Han}]{2,}$/u.test(value)) ?? readings[0];
      return review ? reading || "" : resolveRaid(reading, knownNames);
    });
    const keys = headings.map(nameKey);
    const names = [];
    const locate = sourceRegions(content, regions);
    const namedRaids = [];
    for (const [column, raid] of headings.entries()) {
      if (raid && keys.indexOf(keys[column]) === column) {
        names.push(raid);
        if (review) namedRaids.push({ raid, regions: locate("heading-" + column) });
      }
    }
    const counts = [];
    for (const [row] of content.challengeRows.entries()) {
      const nameId = "role-" + row;
      const nameReading = results.get(nameId);
      const character = readName(nameReading?.text, nameId);
      if (!character && !review) continue;
      for (const [column, raid] of headings.entries()) {
        const key = keys[column];
        if (!raid || keys.indexOf(key) !== keys.lastIndexOf(key)) continue;
        const reading = parseReading(results.get("ratio-" + row + "-" + column)?.text);
        if (reading) {
          const count = { character, raid, reading };
          if (review) {
            count.regions = locate(nameId, "heading-" + column, "ratio-" + row + "-" + column);
            if (Number.isFinite(nameReading?.confidence)) count.nameConfidence = nameReading.confidence;
          }
          counts.push(count);
        }
      }
    }
    const result = review ? { names, namedRaids, counts } : { names, counts };
    if (!includeQuotas) return result;
    const quotas = [];
    const recognizedFooter = ["quota-label", "quota-label-raw"].some((id) => (
      /总计|合计/u.test(cleanName(results.get(id)?.text))
    ));
    if (recognizedFooter) {
      const total = parseReading(results.get("quota-0")?.text);
      if (total) quotas.push(review ? { raid: null, reading: total, regions: locate("quota-label", "quota-0") } : { raid: null, reading: total });
      for (const [column, raid] of headings.entries()) {
        const key = keys[column];
        if (!raid || keys.indexOf(key) !== keys.lastIndexOf(key)) continue;
        const reading = parseReading(results.get("quota-" + (column + 1))?.text);
        if (reading) {
          const quota = { raid, reading };
          if (review) quota.regions = locate("heading-" + column, "quota-" + (column + 1));
          quotas.push(quota);
        }
      }
    }
    return { ...result, quotas };
  }

  function serverStatusColor(red, green, blue) {
    return (red > 105 && red > green + 58 && red > blue + 42 && green < 155)
      || (red > 165 && green > 132 && green > blue + 75)
      || (green > 128 && green > red + 55 && green > blue + 45);
  }

  function serverStatusRows(pixels, width, height, center) {
    const left = Math.round(width * (center - 0.014));
    const right = Math.round(width * (center + 0.014));
    const firstY = Math.ceil(height * 0.17);
    const lastY = Math.floor(height * 0.98);
    const markers = [];
    let start = null;
    let firstX = right;
    let lastX = left;
    for (let y = firstY; y <= lastY; y += 1) {
      let hits = 0;
      for (let x = left; x < right && y < lastY; x += 1) {
        const index = 4 * (y * width + x);
        if (serverStatusColor(pixels[index], pixels[index + 1], pixels[index + 2])) {
          hits += 1;
          firstX = Math.min(firstX, x);
          lastX = Math.max(lastX, x);
        }
      }
      if (hits >= Math.max(2, width * 0.0015)) {
        if (start === null) start = y;
      } else {
        const length = start === null ? 0 : y - start;
        const markerWidth = lastX - firstX;
        if (length >= width * 0.005 && length <= width * 0.021
          && markerWidth >= width * 0.006 && markerWidth <= width * 0.022) {
          markers.push({ x: (firstX + lastX) / (2 * width), y: (start + y - 1) / (2 * height) });
        }
        start = null;
        firstX = right;
        lastX = left;
      }
    }
    return markers;
  }

  async function serverCardRegions(file, content) {
    const opened = await openImage(file);
    const canvas = document.createElement("canvas");
    try {
      const scale = Math.min(1, 1600 / Math.max(opened.width, opened.height));
      canvas.width = Math.max(1, Math.round(opened.width * content.width * scale));
      canvas.height = Math.max(1, Math.round(opened.height * content.height * scale));
      const { width, height } = canvas;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) return [];
      context.drawImage(opened.image, opened.width * content.x, opened.height * content.y,
        opened.width * content.width, opened.height * content.height, 0, 0, width, height);
      const pixels = context.getImageData(0, 0, width, height).data;
      const defaults = [0.328, 0.675];
      const columns = defaults.map((center) => serverStatusRows(pixels, width, height, center));
      const visibleRows = [...columns[0], ...columns[1]].sort((left, right) => left.y - right.y);
      const aspect = width / height;
      const rowCenters = [];
      for (const { y } of visibleRows) {
        if (!rowCenters.length || y - rowCenters.at(-1) > aspect * 0.018) rowCenters.push(y);
      }
      if (rowCenters.length < 2) return [];
      const centers = columns.map((markers, column) => markers.length
        ? markers.reduce((sum, marker) => sum + marker.x, 0) / markers.length
        : defaults[column]);
      const regions = [];
      for (const [row, y] of rowCenters.entries()) {
        for (const [column, center] of centers.entries()) {
          const id = row + "-" + column;
          regions.push(
            { ...glyph, id: "server-name-" + id, x: center - 0.013, y: y - aspect * 0.0335, width: 0.174, height: aspect * 0.0235,
              darkText: true, threshold: 100 },
            { ...glyph, id: "server-zone-" + id, x: center + 0.0078, y: y - aspect * 0.009, width: 0.175, height: aspect * 0.0175 },
          );
        }
      }
      return regions;
    } finally {
      canvas.width = 0;
      canvas.height = 0;
      opened.release();
    }
  }

  function serverZone(value) {
    const text = cleanName(value).normalize("NFKC").replace(/\s/g, "");
    const name = text.match(/^[\p{Script=Han}·]{1,22}(?:[\dOoIl]{1,3})?[服区]$/u)?.[0];
    return name?.replace(/([\dOoIl]+)(?=[服区]$)/u, (digits) => (
      digits.replace(/[Oo]/g, "0").replace(/[Il]/g, "1")
    )) ?? "";
  }

  async function readServerList(file, progress, { review = false } = {}) {
    const content = await findContent(file);
    const regions = await serverCardRegions(file, content);
    if (!regions.length) return [];
    const results = await readRegions(file, progress, content, regions);
    const locate = sourceRegions(content, regions);
    const cards = [];
    for (let index = 0; index < regions.length; index += 2) {
      const nameId = regions[index].id;
      const zoneId = regions[index + 1].id;
      const zone = serverZone(results.get(zoneId)?.text);
      const reading = results.get(nameId);
      const character = readName(reading?.text, nameId);
      if (!zone || (!character && !review)) continue;
      const card = { character, zone, regions: locate(nameId, zoneId) };
      if (Number.isFinite(reading?.confidence)) card.nameConfidence = reading.confidence;
      cards.push(card);
    }
    return cards;
  }

  window.JingheRosterLayout = { orientScreenshot, readRoles, readChallenges, readServerList, readRoleNames };
})();
