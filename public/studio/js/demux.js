// MP4 解封装的公共部分：顺序读文件直到 moov 出现、取视频轨的解码配置与时间轴、继续读剩余数据。
// 只在 worker 里运行，供 media-worker（探测 / 镜头探测）和 export-worker（片段导出）共用
import { createFile, Log } from '../vendor/mp4box/mp4box.all.js';

Log.setLogLevel(Log.error);

export const CHUNK = 4 * 1024 * 1024;
export const tick = () => new Promise((r) => setTimeout(r, 0));

export const fail = (message, code = '') => {
  throw Object.assign(new Error(message), { code });
};

// 顺序读文件直到 moov 解析完成。moov 在文件尾时，之前读过的数据已被解析器丢弃，后续从目标位置重新读即可
export async function openUntilReady(file, state, cancelled) {
  const f = createFile();
  let parseError = null;
  f.onError = (mod, text) => { parseError = text || '解析出错'; };
  while (!f.moov && state.pos < file.size) {
    if (cancelled?.()) fail('已取消', 'ABORT');
    if (parseError) fail('不是有效的 MP4 文件', 'NOT_MP4');
    const end = Math.min(file.size, state.pos + CHUNK);
    const buf = await file.slice(state.pos, end).arrayBuffer();
    buf.fileStart = state.pos;
    try {
      const next = f.appendBuffer(buf, end >= file.size);
      state.pos = next != null && next > end ? next : end;
    } catch (err) {
      fail('不是有效的 MP4 文件', 'NOT_MP4');
    }
    await tick();
  }
  if (!f.moov) fail(parseError ? '不是有效的 MP4 文件' : '文件不完整，没有找到 MP4 索引', 'NOT_MP4');
  return f;
}

// 按块继续读文件并喂给解析器，直到读完或 state.stop 被置位；读完（或停下）后置 state.done。shouldPause 返回 true 时先不读
export function feedRest(file, f, state, cancelled, shouldPause) {
  return (async () => {
  while (!state.stop && state.pos < file.size) {
    if (cancelled?.()) return;
    while (shouldPause?.() && !state.stop && !cancelled?.()) await tick();
    if (state.stop || cancelled?.()) return;
    const end = Math.min(file.size, state.pos + CHUNK);
      const buf = await file.slice(state.pos, end).arrayBuffer();
      buf.fileStart = state.pos;
      const next = f.appendBuffer(buf, end >= file.size);
      state.pos = next != null && next > end ? next : end;
      if (end >= file.size) f.flush();
      await tick();
    }
    state.done = true;
  })();
}

// AVC 的解码配置（avcC）：WebCodecs 需要原始字节，这里按字段重新拼出来
export function avcConfigBytes(avcC) {
  const out = [1, avcC.AVCProfileIndication, avcC.profile_compatibility, avcC.AVCLevelIndication, 0xfc | (avcC.lengthSizeMinusOne & 3)];
  const pushSets = (sets) => {
    for (const s of sets) out.push((s.length >> 8) & 0xff, s.length & 0xff, ...s.data);
  };
  out.push(0xe0 | (avcC.SPS.length & 0x1f));
  pushSets(avcC.SPS);
  out.push(avcC.PPS.length & 0xff);
  pushSets(avcC.PPS);
  return new Uint8Array(out);
}

// 把视频轨定位到不晚于 time（秒，媒体时间轴）的关键帧，返回该从哪里开始读数据。
// 不用 ISOFile.seek()：它会按「时长」跳过超出时长的轨，选区靠近片尾时会整条跳过、落到文件末尾
export function seekVideo(parser, trak, time) {
  const samples = trak.samples || [];
  if (!samples.length) return { offset: 0, time: 0 };
  let rap = 0;
  for (let j = 0; j < samples.length; j++) {
    const s = samples[j];
    if (j > 0 && s.cts > time * s.timescale) break;
    if (s.is_sync) rap = j;
  }
  trak.nextSample = rap;
  parser.resetExtractedTrackStateAfterSeek?.(trak);
  const sample = samples[rap];
  const offset = sample.offset + (sample.alreadyRead || 0);
  return {
    offset: parser.stream.getEndFilePositionAfter ? parser.stream.getEndFilePositionAfter(offset) : offset,
    time: sample.cts / sample.timescale,
  };
}

export function videoConfig(trak, track) {
  const entry = trak.mdia?.minf?.stbl?.stsd?.entries?.[0];
  const config = {
    codec: (entry?.getCodec && entry.getCodec()) || track.codec,
    codedWidth: track.track_width,
    codedHeight: track.track_height,
  };
  if (entry?.avcC) config.description = avcConfigBytes(entry.avcC);
  else if (entry?.hvcC) config.description = new Uint8Array(entry.hvcC.data || []);
  return { config, fourcc: entry?.type || '' };
}

// 视频轨的时间轴：刻度、片尾时间、编辑列表带来的 0 点偏移。
// 带编辑列表的文件，媒体时间轴的 0 点比影片时间轴晚 media_time；换算成影片时间要扣掉
export function videoTimeline(f, track) {
  const timescale = track.timescale || 1;
  const edit = f.getTrackById(track.id)?.edts?.elst?.entries?.find((e) => e.media_time >= 0);
  return {
    timescale,
    endT: track.duration ? track.duration / timescale : Infinity,
    editShift: edit ? edit.media_time : 0,
  };
}

// 把视频帧缩成 w×h 的 RGBA 像素。优先 WebGL（上传 + 采样回读，每帧不到 1ms），不行再退回 2D 画布。
// 返回的缓冲区按图片正常朝向排列（第 0 行是画面顶部）；注意它是复用的，调用方要留存就得拷贝一份
export function makeSampler(w, h) {
  const canvas = new OffscreenCanvas(w, h);
  const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
  if (gl) {
    try {
      const compile = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        return s;
      };
      const prog = gl.createProgram();
      gl.attachShader(prog, compile(gl.VERTEX_SHADER, 'attribute vec2 p; varying vec2 v; void main(){ v = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }'));
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, 'precision mediump float; varying vec2 v; uniform sampler2D s; void main(){ gl_FragColor = texture2D(s, v); }'));
      gl.linkProgram(prog);
      gl.useProgram(prog);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, 'p');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
      gl.viewport(0, 0, w, h);
      const out = new Uint8Array(w * h * 4);
      return (frame) => {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, out);
        return out;
      };
    } catch (err) {
      console.warn('WebGL 取样不可用，改用 2D 画布', err);
    }
  }
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  return (frame) => {
    ctx.drawImage(frame, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h).data;
  };
}
