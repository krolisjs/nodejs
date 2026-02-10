import { codec, config } from 'krolis';
import { onMessage } from './decoder';

const { CacheState, GOPState, DecoderMessageEvent, DecoderMessageType } = codec.define;

const HASH: Record<string, codec.define.Cache> = {};
let messageId = 0;

class FfmpegDecoder extends codec.abstractDecoder.AbstractDecoder {
  onMessage: Function;

  constructor(url: string) {
    super(url);
    this.onMessage = (e: {
      url: string,
      id: number,
      type: codec.define.DecoderMessageEvent,
      data: any,
    }) => {
      if (!e.data) {
        return;
      }
      const { url, type, data } = e;
      const cache = HASH[url];
      // 预防，应该不会，除非release()了
      if (!cache) {
        return;
      }
      if (type === DecoderMessageEvent.META) {
        cache.state = CacheState.META;
        cache.meta = data.meta;
        cache.gopList = data.simpleGOPList.map((item: codec.define.SimpleGOP) => {
          return {
            ...item,
            state: GOPState.NONE,
            videoFrames: [],
            users: [],
          };
        });
        cache.metaList.splice(0).forEach((item: codec.abstractDecoder.AbstractDecoder) => {
          // 设置gopIndex
          item.start(item.currentTime);
          item.emit(codec.decoderEvent.META, data.meta);
        });
      }
      else if (type === DecoderMessageEvent.DECODED_FRAME) {
        const gop = cache.gopList[data.index];
        gop.state = GOPState.DECODED_FRAME;
        // 新资源，只有一帧，ImageData类型伪装成VideoFrame
        gop.videoFrames = [e.data.data];
        gop.users.forEach((item) => {
          if (item.gopIndex === gop.index) {
            item.emit(codec.decoderEvent.CANPLAY, gop);
          }
        });
      }
    };
  }

  start(time: number) {
    this.currentTime = time;
    const { url, id } = this;
    const cache = HASH[url];
    if (cache) {
      // 重复设置currentTime，还在读meta要忽略
      if (cache.state === CacheState.LOADING_META) {
        if (!cache.metaList.includes(this)) {
          cache.metaList.push(this);
          cache.loadList.push(this);
          cache.count++;
        }
      }
      else if (cache.state === CacheState.META) {
        // 无论是整体加载还是分段加载，所有的都存入loadList一起处理
        if (!cache.loadList.includes(this)) {
          cache.loadList.push(this);
          cache.count++;
          this.emit(codec.decoderEvent.META, cache.meta);
        }
        this.process(time);
      }
      else if (cache.state === CacheState.ERROR) {
        this.emit(codec.decoderEvent.ERROR, cache.error);
      }
      return;
    }
    HASH[url] = {
      state: CacheState.LOADING_META,
      metaList: [this],
      loadList: [this],
      meta: {
        duration: 0,
        fileSize: 0,
      },
      gopList: [],
      singleHash: {},
      count: 1,
    };

    const mes = {
      url,
      id,
      type: DecoderMessageType.META,
      messageId: messageId++,
      gopMinDuration: config.gopMinDuration,
    };
    onMessage(mes as any).then(res => {
      this.onMessage(res);
    });
  }

  process(time: number) {
    if (time < -config.decodeNextDuration) {
      this.releaseGOPList();
      return;
    }
    const cache = HASH[this.url];
    // 理论不会，预防被回收
    if (!cache || cache.state === CacheState.NONE || cache.state === CacheState.LOADING_META) {
      return;
    }
    const duration = cache.meta.duration;
    const gopList = cache.gopList;
    if (!gopList.length) {
      return;
    }
    if (time >= duration + config.decodeNextDuration) {
      this.releaseGOPList();
      return;
    }
    // 查找最近前置关键帧，从关键帧开始解析，直到下一个关键帧为止
    const gopIndex = this.getForwardsNearestGOPIndex(time);
    this.gopIndex = gopIndex;
    const gop = gopList[gopIndex];
    if (!gop) {
      return;
    }
    this.decodeGOP(gop);
  }

  decodeGOP(gop: codec.define.CacheGOP) {
    if (gop.state === GOPState.ERROR) {
      return;
    }
    let isNewer = false;
    if (!gop.users.includes(this)) {
      isNewer = true;
      gop.users.push(this);
    }
    // 线程异步可能别的gop解码完成了，也可能自己解码完成，播放时不停调用
    if (gop.state === GOPState.DECODED) {
      if (isNewer) {
        this.emit(codec.decoderEvent.CANPLAY, gop);
      }
      return;
    }
    // 剩下只有可能NONE或者DECODING状态了，去重记录发起方id
    if (gop.state === GOPState.DECODING) {
      return;
    }
    gop.state = GOPState.DECODING;
    // gop.videoFrames.splice(0).forEach(item => item.close());
    const mes = {
      url: this.url,
      type: DecoderMessageType.DECODED_FRAME,
      id: this.id,
      messageId: messageId++,
      index: gop.index,
      mute: config.mute,
      time: 0,
    };
    onMessage(mes as any).then(res => {
      this.onMessage(res);
    });
  }

  getFrameByTime(time: number) {
    const cache = HASH[this.url];
    const duration = cache.meta.duration;
    const gopList = cache.gopList;
    // 精度计算或者时间轴时长问题，duration给个误差，最后获取帧内容自动兜底
    if (time < 0 || !gopList.length || time > duration + 1e-3) {
      return;
    }
    let gop: codec.define.CacheGOP | undefined;
    if (gopList.length === 1) {
      gop = gopList[0];
    }
    else {
      const i = this.getForwardsNearestGOPIndex(time);
      if (i > -1) {
        gop = gopList[i];
      }
    }
    if (!gop) {
      return;
    }
    if (gop.state === GOPState.DECODED_FRAME) {
      const list = gop.videoFrames;
      if (!list.length) {
        return;
      }
      if (list.length === 1) {
        return list[0];
      }
    }
  }

  getForwardsNearestGOPIndex(time: number) {
    const cache = HASH[this.url];
    const duration = cache.meta.duration;
    const gopList = cache.gopList;
    // 超过duration+1e-3限制为空，为了防止精度计算导致最后一帧时间不太准确找不到正确索引
    if (time < -config.decodeNextDuration || !gopList.length || time > duration + 1e-3) {
      return -1;
    }
    if (gopList.length === 1 || time <= 0) {
      return 0;
    }
    // ffmpeg特殊逻辑，整体作为一个gop
    return -1;
  }

  releaseGOPList() {}

  release() {}

  get gopList() {
    return HASH[this.url]?.gopList;
  }

  get currentGOP() {
    return HASH[this.url]?.gopList[this.gopIndex];
  }
}

export default FfmpegDecoder;
