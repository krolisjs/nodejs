import fs from 'node:fs';
import { createCanvas, Canvas, ImageData } from '@napi-rs/canvas';
const createGL = require('gl');
import { codec, inject, parser, refresh } from 'krolis';
import FfmpegDecoder from './ffmpeg-decoder';

export * from 'krolis';

const CANVAS: Record<string, Canvas> = {};

// @ts-ignore，ctx缺少drawFocusIfNeeded()目前没用到
inject.getOffscreenCanvas = function(width: number, height: number, key?: string, contextAttributes?: any) {
  let o: Canvas;
  if (!key) {
    o = createCanvas(width, height);
  }
  else if (!CANVAS[key]) {
    o = CANVAS[key] = createCanvas(width, height);
  }
  else {
    o = CANVAS[key];
  }
  // 防止小数向上取整
  width = Math.ceil(width);
  height = Math.ceil(height);
  const ctx = o.getContext('2d');
  return {
    get canvas() {
      return ctx.getImageData(0, 0, width, height); // 供createTexture()的传入纹理
    },
    ctx,
    width,
    height,
    available: true,
    release() {},
  };
}

codec.setDecoder(FfmpegDecoder);

export function encode(json: parser.ItemRoot) {
  const gl = createGL(json.props.style.width, json.props.style.height);
  const root = parser.parseRoot(json, { gl });


  root.on(refresh.refreshEvent.REFRESH_COMPLETE, () => {
    const pixels = new Uint8Array(300 * 200 * 4);
    gl.readPixels(0, 0, 300, 200, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    const canvas = createCanvas(300, 200);
    const ctx = canvas.getContext('2d');
    const imgData = new ImageData(new Uint8ClampedArray(pixels), 300, 200);
    ctx.putImageData(imgData, 0, 0);
    const reverseY = createCanvas(300, 200);
    const ctx2 = reverseY.getContext('2d');
    ctx2.scale(1, -1);
    ctx2.drawImage(canvas, 0, -200);
    fs.writeFileSync('./1.png', reverseY.toBuffer('image/png'));
  });
}
