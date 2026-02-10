import { Writable } from 'node:stream';
import ffmpeg from 'fluent-ffmpeg';
import { ImageData } from '@napi-rs/canvas';
import { codec } from 'krolis';

const { DecoderMessageEvent, GOPState, DecoderMessageType } = codec.define;

type FileData = {
  videoTrack?: ffmpeg.FfprobeStream,
  audioTrack?: ffmpeg.FfprobeStream,
  gopList: codec.define.GOP[],
};

const FILE_HASH: Record<string, FileData> = {};

async function getMetaData(url: string): Promise<ffmpeg.FfprobeData> {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(url, (err, metadata) => {
      if (err) reject(err);
      else resolve(metadata);
    });
  });
}

async function getFrameAtTime(url: string, time: number, width: number, height: number) {
  return new Promise((resolve, reject) => {
    const FRAME_SIZE = width * height * 4; // RGBA 占 4 字节
    let pixelBuffer = Buffer.alloc(0);
    ffmpeg(url)
      .inputOptions([
        '-reconnect 1',
        '-reconnect_streamed 1',
        '-reconnect_delay_max 5',
      ])
      .seekInput(time)
      .outputOptions([
        '-f rawvideo',      // 输出原始像素
        '-pix_fmt rgba',    // 转换颜色空间为 RGBA，方便 WebGL
        '-vframes 1',       // 只取一帧
        `-s ${width}x${height}`, // 强制缩放
      ])
      .on('stderr', (line) => {
        // console.log('FFmpeg Log:', line); // 如果有问题，取消注释查看具体报错
      })
      .on('error', (err) => {
        reject(err);
      })
      .pipe(new Writable({
        write(chunk, encoding, callback) {
          pixelBuffer = Buffer.concat([pixelBuffer, chunk]);
          callback();
        },
        final(callback) {
          if (pixelBuffer.length >= FRAME_SIZE) {
            const uint8Array = new Uint8ClampedArray(
              pixelBuffer.buffer,
              pixelBuffer.byteOffset,
              FRAME_SIZE
            );
            const imageData = new ImageData(uint8Array, width, height);
            resolve(imageData);
            // 返回 Uint8Array 供 WebGL 使用
            // resolve(new Uint8Array(pixelBuffer.slice(0, FRAME_SIZE)));
          } else {
            reject(new Error(`像素数据读取不足: 期望 ${FRAME_SIZE}，实际 ${pixelBuffer.length}`));
          }
          callback();
        }
      }));
  });
}

export async function onMessage(e: {
  url: string,
  id: number,
  index: number,
  type: codec.define.DecoderMessageType,
  messageId: number,
  time: number,
  mute: number,
}): Promise<{
  url: string;
  type: codec.define.DecoderMessageEvent;
  data: any;
} | undefined> {
  const { url, id, index, type, time } = e;
  if (!FILE_HASH[url]) {
    FILE_HASH[url] = {
      gopList: [],
    };
  }
  const fileData = FILE_HASH[url];
  if (type === DecoderMessageType.META) {
    // 解封装的基础信息
    const meta: codec.define.VideoAudioMeta = {
      duration: 0,
      fileSize: 0,
    };
    const metadata = await getMetaData(url);
    meta.duration = (metadata.format.duration || 0) * 1e3;
    meta.fileSize = metadata.format.size || 0;
    const videoTrack = metadata.streams.find(item => item.codec_type === 'video');
    // fluent-ffmpeg没有封装ffprobe()命令，这里视为一整个大GOP
    if (videoTrack) {
      fileData.videoTrack = videoTrack;
      const duration = +videoTrack.duration!;
      meta.video = {
        id: videoTrack.index,
        languageCode: '',
        codec: videoTrack.codec_name || null,
        name: videoTrack.name,
        codedWidth: videoTrack.coded_width || 0,
        codedHeight: videoTrack.coded_height || 0,
        displayWidth: videoTrack.width || 0,
        displayHeight: videoTrack.height || 0,
        width: videoTrack.width || 0,
        height: videoTrack.height || 0,
        timeResolution: parseFloat(videoTrack.time_base || '0'),
        rotation: 0,
        timestamp: videoTrack.start_time || 0,
        duration,
      };
      fileData.gopList.push({
        state: GOPState.NONE,
        index: 0,
        sequenceNumber: 0,
        timestamp: meta.video.timestamp * 1e3,
        duration: meta.video.duration * 1e3,
        audioTimestamp: 0,
        audioDuration: 0,
        users: [],
      });
    }
    const audioTrack = metadata.streams.find(item => item.codec_type === 'audio');
    if (audioTrack) {
      fileData.audioTrack = audioTrack;
      const duration = +audioTrack.duration! * 1e3;
      meta.audio = {
        id: audioTrack.index,
        languageCode: '',
        codec: audioTrack.codec_name || null,
        name: audioTrack.name,
        numberOfChannels: audioTrack.channels || 0,
        sampleRate: audioTrack.sample_rate || 0,
        timestamp: (audioTrack.start_time || 0) * 1e3,
        duration,
      };
    }
    const simpleGOPList: codec.define.SimpleGOP[] = fileData.gopList.map(item => {
      return {
        index: item.index,
        sequenceNumber: item.sequenceNumber,
        timestamp: item.timestamp,
        duration: item.duration,
        audioTimestamp: item.audioTimestamp,
        audioDuration: item.audioDuration,
      };
    });
    return {
      url,
      type: DecoderMessageEvent.META,
      data: { meta, simpleGOPList },
    };
  }
  else if (type === DecoderMessageType.DECODED_FRAME) {
    const gop = fileData.gopList[index];
    // 理论不会，预防，只有加载成功后才会进入解码状态
    if (!gop || gop.state === GOPState.ERROR) {
      return;
    }
    // 剩下只有可能NONE或DECODING状态了，去重记录发起方id
    if (!gop.users.includes(id)) {
      gop.users.push(id);
    }
    gop.state = GOPState.DECODED_FRAME;
    const data = await getFrameAtTime(url, time, fileData.videoTrack!.width!, fileData.videoTrack!.height!);
    return {
      url,
      type: DecoderMessageEvent.DECODED_FRAME,
      data: {
        index,
        data,
      },
    };
  }
}
