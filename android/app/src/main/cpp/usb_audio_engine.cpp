#include <jni.h>
#include <android/log.h>
#include <linux/usbdevice_fs.h>
#include <sys/ioctl.h>
#include <sys/resource.h>
#include <poll.h>
#include <unistd.h>
#include <errno.h>
#include <pthread.h>

#include <atomic>
#include <algorithm>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <thread>
#include <vector>

#define LOG_TAG "FoominiUsbAudio"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

namespace {

// Lock-free SPSC PCM Ring Buffer (2 MB, power-of-two capacity)
class SpscRingBuffer {
public:
    static constexpr size_t kCapacity = 2 * 1024 * 1024;
    static constexpr size_t kMask = kCapacity - 1;

    SpscRingBuffer() : buf_(kCapacity, 0) {}

    void reset() {
        head_.store(0, std::memory_order_release);
        tail_.store(0, std::memory_order_release);
    }

    size_t availableRead() const {
        size_t h = head_.load(std::memory_order_acquire);
        size_t t = tail_.load(std::memory_order_acquire);
        return h - t;
    }

    size_t availableWrite() const {
        return kCapacity - availableRead();
    }

    size_t write(const uint8_t* src, size_t len) {
        size_t avail = availableWrite();
        size_t toWrite = std::min(len, avail);
        if (toWrite == 0) return 0;

        size_t h = head_.load(std::memory_order_relaxed);
        size_t idx = h & kMask;
        size_t first = std::min(toWrite, kCapacity - idx);
        std::memcpy(buf_.data() + idx, src, first);
        if (toWrite > first) {
            std::memcpy(buf_.data(), src + first, toWrite - first);
        }
        head_.store(h + toWrite, std::memory_order_release);
        return toWrite;
    }

    size_t read(uint8_t* dst, size_t len) {
        size_t avail = availableRead();
        size_t toRead = std::min(len, avail);
        if (toRead == 0) return 0;

        size_t t = tail_.load(std::memory_order_relaxed);
        size_t idx = t & kMask;
        size_t first = std::min(toRead, kCapacity - idx);
        std::memcpy(dst, buf_.data() + idx, first);
        if (toRead > first) {
            std::memcpy(dst + first, buf_.data(), toRead - first);
        }
        tail_.store(t + toRead, std::memory_order_release);
        return toRead;
    }

private:
    std::vector<uint8_t> buf_;
    std::atomic<size_t> head_{0};
    std::atomic<size_t> tail_{0};
};

struct UsbAudioEngine {
    SpscRingBuffer ring;
    std::thread pumpThread;
    std::atomic<bool> running{false};
    std::atomic<bool> paused{false};
    std::atomic<uint64_t> framesPlayed{0};
    std::atomic<uint64_t> underruns{0};
    std::atomic<float> softwareGain{1.0f};
    std::atomic<bool> fixedBitPerfectVolume{true};

    // Active stream config
    int fd = -1;
    int ifaceNum = 0;
    int altSetting = 0;
    int epOut = 0;
    int maxPacketSize = 0;
    int epFeedback = 0;
    int feedbackMaxPacket = 4;
    bool isHighSpeed = true;
    int bInterval = 1;
    int sampleRate = 44100;
    int channels = 2;
    int inputBytesPerSample = 2;   // 2=S16_LE, 3=S24_3LE (incl. DoP), 4=S32_LE
    int usbSubslotBytes = 4;       // 2=16-bit, 3=S24_3LE, 4=S32_LE/24-in-32
    bool isDop = false;

    uint8_t dopSilenceMarker = 0x05;

    static usbdevfs_urb* allocIsoUrb(int numPackets) {
        size_t sz = sizeof(usbdevfs_urb) + static_cast<size_t>(numPackets) * sizeof(usbdevfs_iso_packet_desc);
        auto* urb = static_cast<usbdevfs_urb*>(std::calloc(1, sz));
        return urb;
    }

    int setAltInterface(int iface, int alt) {
        usbdevfs_setinterface setif{};
        setif.interface = static_cast<unsigned int>(iface);
        setif.altsetting = static_cast<unsigned int>(alt);
        int rc = ioctl(fd, USBDEVFS_SETINTERFACE, &setif);
        if (rc < 0) {
            LOGE("USBDEVFS_SETINTERFACE(iface=%d, alt=%d) failed: errno=%d (%s)", iface, alt, errno, strerror(errno));
        }
        return rc;
    }

    // Packs input PCM (S16_LE / S24_3LE / S32_LE / DoP S24_3LE) -> DAC wire subslot format (2/3/4 bytes)
    // ZERO multiplication in Bit-Perfect / DoP mode!
    void packFramesToUsb(const uint8_t* in, uint8_t* out, int frameCount) {
        const int totalSamples = frameCount * channels;
        const bool applyGain = (!isDop && !fixedBitPerfectVolume.load(std::memory_order_relaxed));
        const float gain = applyGain ? std::clamp(softwareGain.load(std::memory_order_relaxed), 0.0f, 1.0f) : 1.0f;
        const bool needMul = applyGain && (gain < 0.9995f);

        if (!needMul) {
            // Fast bit-exact zero-DSP paths
            if (inputBytesPerSample == usbSubslotBytes) {
                std::memcpy(out, in, static_cast<size_t>(totalSamples) * usbSubslotBytes);
                return;
            }
            if (inputBytesPerSample == 3 && usbSubslotBytes == 4) {
                // S24_3LE / DoP -> MSB-aligned 24-in-32 [0x00, LSB, MID, MSB/DoP] (XMOS/CT7601/EF499 standard!)
                for (int i = 0; i < totalSamples; ++i) {
                    const uint8_t* s = in + i * 3;
                    uint8_t* d = out + i * 4;
                    d[0] = 0x00;
                    d[1] = s[0];
                    d[2] = s[1];
                    d[3] = s[2];
                }
                return;
            }
            if (inputBytesPerSample == 2 && usbSubslotBytes == 4) {
                // S16_LE -> MSB-aligned 16-in-32 [0x00, 0x00, lo, hi]
                for (int i = 0; i < totalSamples; ++i) {
                    const uint8_t* s = in + i * 2;
                    uint8_t* d = out + i * 4;
                    d[0] = 0x00;
                    d[1] = 0x00;
                    d[2] = s[0];
                    d[3] = s[1];
                }
                return;
            }
            if (inputBytesPerSample == 2 && usbSubslotBytes == 3) {
                // S16_LE -> MSB-aligned 16-in-24 [0x00, lo, hi]
                for (int i = 0; i < totalSamples; ++i) {
                    const uint8_t* s = in + i * 2;
                    uint8_t* d = out + i * 3;
                    d[0] = 0x00;
                    d[1] = s[0];
                    d[2] = s[1];
                }
                return;
            }
            if (inputBytesPerSample == 3 && usbSubslotBytes == 2) {
                // Top 16 bits of 24-bit
                for (int i = 0; i < totalSamples; ++i) {
                    const uint8_t* s = in + i * 3;
                    uint8_t* d = out + i * 2;
                    d[0] = s[1];
                    d[1] = s[2];
                }
                return;
            }
            if (inputBytesPerSample == 4 && usbSubslotBytes == 3) {
                for (int i = 0; i < totalSamples; ++i) {
                    const uint8_t* s = in + i * 4;
                    uint8_t* d = out + i * 3;
                    d[0] = s[1];
                    d[1] = s[2];
                    d[2] = s[3];
                }
                return;
            }
        }

        // Software gain fallback (only when user disables Bit-Perfect Fixed Volume AND !isDop)
        for (int i = 0; i < totalSamples; ++i) {
            int32_t v32 = 0;
            if (inputBytesPerSample == 2) {
                int16_t s16 = static_cast<int16_t>(in[i * 2] | (in[i * 2 + 1] << 8));
                v32 = static_cast<int32_t>(s16) << 16;
            } else if (inputBytesPerSample == 3) {
                const uint8_t* s = in + i * 3;
                v32 = (static_cast<int32_t>(s[0]) << 8)
                    | (static_cast<int32_t>(s[1]) << 16)
                    | (static_cast<int32_t>(static_cast<int8_t>(s[2])) << 24);
            } else {
                const uint8_t* s = in + i * 4;
                v32 = static_cast<int32_t>(s[0] | (s[1] << 8) | (s[2] << 16) | (s[3] << 24));
            }
            int32_t scaled = static_cast<int32_t>(static_cast<double>(v32) * static_cast<double>(gain));
            if (usbSubslotBytes == 2) {
                uint8_t* d = out + i * 2;
                d[0] = static_cast<uint8_t>((scaled >> 16) & 0xFF);
                d[1] = static_cast<uint8_t>((scaled >> 24) & 0xFF);
            } else if (usbSubslotBytes == 3) {
                uint8_t* d = out + i * 3;
                d[0] = static_cast<uint8_t>((scaled >> 8) & 0xFF);
                d[1] = static_cast<uint8_t>((scaled >> 16) & 0xFF);
                d[2] = static_cast<uint8_t>((scaled >> 24) & 0xFF);
            } else {
                uint8_t* d = out + i * 4;
                d[0] = static_cast<uint8_t>(scaled & 0xFF);
                d[1] = static_cast<uint8_t>((scaled >> 8) & 0xFF);
                d[2] = static_cast<uint8_t>((scaled >> 16) & 0xFF);
                d[3] = static_cast<uint8_t>((scaled >> 24) & 0xFF);
            }
        }
    }

    // Fill silence cleanly: for PCM it's zeros; for DoP DSD it MUST be alternating 0x69 bytes + valid 0x05/0xFA markers!
    void fillUsbSilence(uint8_t* out, int frameCount) {
        const int usbFrameBytes = channels * usbSubslotBytes;
        if (!isDop) {
            std::memset(out, 0, static_cast<size_t>(frameCount) * usbFrameBytes);
            return;
        }
        for (int f = 0; f < frameCount; ++f) {
            uint8_t m = dopSilenceMarker;
            dopSilenceMarker = (m == 0x05) ? 0xFA : 0x05;
            for (int c = 0; c < channels; ++c) {
                uint8_t* d = out + (f * channels + c) * usbSubslotBytes;
                if (usbSubslotBytes == 4) {
                    d[0] = 0x00; d[1] = 0x69; d[2] = 0x69; d[3] = m;
                } else if (usbSubslotBytes == 3) {
                    d[0] = 0x69; d[1] = 0x69; d[2] = m;
                }
            }
        }
    }

    void runPump() {
        setpriority(PRIO_PROCESS, 0, -19); // ANDROID_PRIORITY_URGENT_AUDIO

        const int packetsPerSec = isHighSpeed
            ? std::max(1000, 8000 / (1 << std::clamp(bInterval - 1, 0, 3)))
            : std::max(100, 1000 / (1 << std::clamp(bInterval - 1, 0, 3)));

        const int packetsPerUrb = isHighSpeed ? 16 : 8; // 2ms/URB @ HS, 8ms/URB @ FS -> ultra low latency + rock-solid stability
        constexpr int kNumOutUrbs = 8;

        // Nominal frames per packet in 16.16 fixed point
        const uint64_t nominalFp16 = (static_cast<uint64_t>(sampleRate) << 16) / static_cast<uint64_t>(packetsPerSec);
        const uint64_t minFp16 = (nominalFp16 * 98) / 100;
        const uint64_t maxFp16 = (nominalFp16 * 102) / 100;
        uint64_t activeFp16 = nominalFp16;
        uint64_t phaseAcc16 = 0;

        const int usbFrameBytes = channels * usbSubslotBytes;
        const int inFrameBytes = channels * inputBytesPerSample;
        const int maxFramesPerPkt = std::max(1, maxPacketSize / usbFrameBytes);
        const int urbBufBytes = packetsPerUrb * maxPacketSize;

        LOGI("USB ISO pump start: sr=%d ch=%d inB=%d usbB=%d isDop=%d HS=%d pkt/s=%d maxPkt=%d fp16=%llu fbEp=0x%02x",
             sampleRate, channels, inputBytesPerSample, usbSubslotBytes, isDop ? 1 : 0,
             isHighSpeed ? 1 : 0, packetsPerSec, maxPacketSize,
             static_cast<unsigned long long>(nominalFp16), epFeedback);

        std::vector<usbdevfs_urb*> outUrbs(kNumOutUrbs, nullptr);
        std::vector<std::vector<uint8_t>> outBufs(kNumOutUrbs);
        std::vector<uint8_t> scratchIn(static_cast<size_t>(packetsPerUrb * maxFramesPerPkt * inFrameBytes));

        auto prepareAndSubmitOut = [&](int idx) -> bool {
            usbdevfs_urb* urb = outUrbs[idx];
            uint8_t* dstBase = outBufs[idx].data();
            int totalUsbBytes = 0;
            int totalFrames = 0;

            for (int p = 0; p < packetsPerUrb; ++p) {
                phaseAcc16 += activeFp16;
                int pktFrames = static_cast<int>(phaseAcc16 >> 16);
                phaseAcc16 &= 0xFFFFULL;
                pktFrames = std::clamp(pktFrames, 1, maxFramesPerPkt);
                int pktUsbBytes = pktFrames * usbFrameBytes;
                urb->iso_frame_desc[p].length = static_cast<unsigned int>(pktUsbBytes);
                urb->iso_frame_desc[p].actual_length = 0;
                urb->iso_frame_desc[p].status = 0;
                totalUsbBytes += pktUsbBytes;
                totalFrames += pktFrames;
            }

            if (paused.load(std::memory_order_acquire)) {
                fillUsbSilence(dstBase, totalFrames);
            } else {
                const size_t needIn = static_cast<size_t>(totalFrames) * inFrameBytes;
                size_t got = ring.read(scratchIn.data(), needIn);
                int gotFrames = static_cast<int>(got / inFrameBytes);
                if (gotFrames > 0) {
                    packFramesToUsb(scratchIn.data(), dstBase, gotFrames);
                    framesPlayed.fetch_add(static_cast<uint64_t>(gotFrames), std::memory_order_relaxed);
                }
                if (gotFrames < totalFrames) {
                    fillUsbSilence(dstBase + static_cast<size_t>(gotFrames) * usbFrameBytes, totalFrames - gotFrames);
                    if (gotFrames == 0) underruns.fetch_add(1, std::memory_order_relaxed);
                }
            }

            urb->type = USBDEVFS_URB_TYPE_ISO;
            urb->endpoint = static_cast<unsigned char>(epOut);
            urb->flags = USBDEVFS_URB_ISO_ASAP;
            urb->buffer = dstBase;
            urb->buffer_length = totalUsbBytes;
            urb->number_of_packets = packetsPerUrb;
            urb->usercontext = reinterpret_cast<void*>(static_cast<uintptr_t>(idx + 1));

            if (ioctl(fd, USBDEVFS_SUBMITURB, urb) < 0) {
                LOGE("USBDEVFS_SUBMITURB out[%d] failed: errno=%d (%s)", idx, errno, strerror(errno));
                return false;
            }
            return true;
        };

        // Optional Explicit Async Feedback IN URB (UAC2 16.16 or UAC1 10.14 rate feedback!)
        usbdevfs_urb* fbUrb = nullptr;
        uint8_t fbBuf[16] = {0};
        auto submitFeedback = [&]() {
            if (!fbUrb || epFeedback == 0) return;
            fbUrb->type = USBDEVFS_URB_TYPE_ISO;
            fbUrb->endpoint = static_cast<unsigned char>(epFeedback);
            fbUrb->flags = USBDEVFS_URB_ISO_ASAP;
            fbUrb->buffer = fbBuf;
            fbUrb->buffer_length = std::min(feedbackMaxPacket, 8);
            fbUrb->number_of_packets = 1;
            fbUrb->iso_frame_desc[0].length = static_cast<unsigned int>(std::min(feedbackMaxPacket, 8));
            fbUrb->iso_frame_desc[0].actual_length = 0;
            fbUrb->iso_frame_desc[0].status = 0;
            fbUrb->usercontext = reinterpret_cast<void*>(static_cast<uintptr_t>(0xFF00));
            ioctl(fd, USBDEVFS_SUBMITURB, fbUrb);
        };

        int submitted = 0;
        for (int i = 0; i < kNumOutUrbs; ++i) {
            outUrbs[i] = allocIsoUrb(packetsPerUrb);
            outBufs[i].resize(urbBufBytes, 0);
            if (!prepareAndSubmitOut(i)) break;
            submitted++;
        }

        if (epFeedback != 0) {
            fbUrb = allocIsoUrb(1);
            submitFeedback();
        }

        // Main URB reap & resubmit loop
        while (running.load(std::memory_order_acquire) && submitted > 0) {
            pollfd pfd{};
            pfd.fd = fd;
            pfd.events = POLLOUT;
            int pr = poll(&pfd, 1, 25);
            if (pr < 0) {
                if (errno == EINTR) continue;
                LOGE("poll(usb fd) failed: errno=%d", errno);
                break;
            }
            if (pr == 0) continue;

            while (running.load(std::memory_order_acquire)) {
                usbdevfs_urb* reaped = nullptr;
                int rc = ioctl(fd, USBDEVFS_REAPURBNDELAY, &reaped);
                if (rc < 0) {
                    if (errno == EAGAIN) break;
                    if (errno == ENODEV) {
                        LOGW("USB DAC disconnected (ENODEV)");
                        running.store(false, std::memory_order_release);
                        break;
                    }
                    break;
                }
                if (!reaped) break;

                uintptr_t tag = reinterpret_cast<uintptr_t>(reaped->usercontext);
                if (tag == 0xFF00) {
                    // Explicit async clock feedback from DAC crystal!
                    if (reaped->iso_frame_desc[0].status == 0) {
                        unsigned int len = reaped->iso_frame_desc[0].actual_length;
                        uint64_t fbFp16 = 0;
                        if (len >= 4 && isHighSpeed) {
                            // UAC2 High-Speed 16.16 format (frames per microframe)
                            uint32_t raw = static_cast<uint32_t>(fbBuf[0])
                                | (static_cast<uint32_t>(fbBuf[1]) << 8)
                                | (static_cast<uint32_t>(fbBuf[2]) << 16)
                                | (static_cast<uint32_t>(fbBuf[3]) << 24);
                            fbFp16 = raw;
                        } else if (len >= 3) {
                            // UAC1 Full-Speed 10.14 format -> shift left 2 to 16.16
                            uint32_t raw = static_cast<uint32_t>(fbBuf[0])
                                | (static_cast<uint32_t>(fbBuf[1]) << 8)
                                | (static_cast<uint32_t>(fbBuf[2]) << 16);
                            fbFp16 = static_cast<uint64_t>(raw) << 2;
                        }
                        if (fbFp16 >= minFp16 && fbFp16 <= maxFp16) {
                            // Gently smooth feedback (7/8 old + 1/8 new) for jitter immunity
                            activeFp16 = (activeFp16 * 7 + fbFp16) >> 3;
                        }
                    }
                    submitFeedback();
                } else if (tag >= 1 && tag <= kNumOutUrbs) {
                    int idx = static_cast<int>(tag - 1);
                    if (!prepareAndSubmitOut(idx)) {
                        running.store(false, std::memory_order_release);
                        break;
                    }
                }
            }
        }

        // Discard and reap any in-flight URBs cleanly
        for (int i = 0; i < kNumOutUrbs; ++i) {
            if (outUrbs[i]) ioctl(fd, USBDEVFS_DISCARDURB, outUrbs[i]);
        }
        if (fbUrb) ioctl(fd, USBDEVFS_DISCARDURB, fbUrb);

        for (int drain = 0; drain < kNumOutUrbs + 2; ++drain) {
            usbdevfs_urb* r = nullptr;
            if (ioctl(fd, USBDEVFS_REAPURBNDELAY, &r) < 0) break;
        }
        for (int i = 0; i < kNumOutUrbs; ++i) {
            if (outUrbs[i]) { std::free(outUrbs[i]); outUrbs[i] = nullptr; }
        }
        if (fbUrb) { std::free(fbUrb); fbUrb = nullptr; }

        // Return streaming interface to zero-bandwidth alternate setting 0
        setAltInterface(ifaceNum, 0);
        LOGI("USB ISO pump stopped cleanly (frames=%llu, underruns=%llu)",
             static_cast<unsigned long long>(framesPlayed.load()),
             static_cast<unsigned long long>(underruns.load()));
    }

    bool start(int usbFd, int iface, int alt, int outEp, int maxPkt,
               int fbEp, int fbMaxPkt, bool hs, int interval,
               int sr, int ch, int inBytes, int subslotBytes, bool dop) {
        stop();
        fd = usbFd;
        ifaceNum = iface;
        altSetting = alt;
        epOut = outEp;
        maxPacketSize = maxPkt;
        epFeedback = fbEp;
        feedbackMaxPacket = fbMaxPkt > 0 ? fbMaxPkt : 4;
        isHighSpeed = hs;
        bInterval = interval > 0 ? interval : 1;
        sampleRate = sr;
        channels = ch > 0 ? ch : 2;
        inputBytesPerSample = inBytes;
        usbSubslotBytes = subslotBytes;
        isDop = dop;
        dopSilenceMarker = 0x05;

        if (setAltInterface(ifaceNum, altSetting) < 0) {
            return false;
        }

        ring.reset();
        framesPlayed.store(0, std::memory_order_release);
        underruns.store(0, std::memory_order_release);
        paused.store(false, std::memory_order_release);
        running.store(true, std::memory_order_release);

        pumpThread = std::thread(&UsbAudioEngine::runPump, this);
        return true;
    }

    void stop() {
        running.store(false, std::memory_order_release);
        if (pumpThread.joinable()) {
            pumpThread.join();
        }
    }
};

UsbAudioEngine gEngine;

} // namespace

extern "C" {

JNIEXPORT jboolean JNICALL
Java_com_foomini_android_audio_UsbExclusiveDacManager_nativeStartStream(
    JNIEnv*, jobject,
    jint fd, jint ifaceNum, jint altSetting, jint epOut, jint maxPacketSize,
    jint epFeedback, jint fbMaxPacket, jboolean isHighSpeed, jint bInterval,
    jint sampleRate, jint channels, jint inputBytesPerSample, jint usbSubslotBytes, jboolean isDop) {
    bool ok = gEngine.start(
        fd, ifaceNum, altSetting, epOut, maxPacketSize,
        epFeedback, fbMaxPacket, isHighSpeed == JNI_TRUE, bInterval,
        sampleRate, channels, inputBytesPerSample, usbSubslotBytes, isDop == JNI_TRUE);
    return ok ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT void JNICALL
Java_com_foomini_android_audio_UsbExclusiveDacManager_nativeStopStream(JNIEnv*, jobject) {
    gEngine.stop();
}

JNIEXPORT jint JNICALL
Java_com_foomini_android_audio_UsbExclusiveDacManager_nativeWritePcm(
    JNIEnv* env, jobject, jbyteArray data, jint offset, jint length) {
    if (!data || length <= 0 || !gEngine.running.load(std::memory_order_acquire)) return 0;
    jbyte* ptr = env->GetByteArrayElements(data, nullptr);
    if (!ptr) return 0;
    size_t written = gEngine.ring.write(reinterpret_cast<const uint8_t*>(ptr + offset), static_cast<size_t>(length));
    env->ReleaseByteArrayElements(data, ptr, JNI_ABORT);
    return static_cast<jint>(written);
}

JNIEXPORT void JNICALL
Java_com_foomini_android_audio_UsbExclusiveDacManager_nativeFlush(JNIEnv*, jobject) {
    gEngine.ring.reset();
}

JNIEXPORT void JNICALL
Java_com_foomini_android_audio_UsbExclusiveDacManager_nativeSetPaused(JNIEnv*, jobject, jboolean p) {
    gEngine.paused.store(p == JNI_TRUE, std::memory_order_release);
}

JNIEXPORT void JNICALL
Java_com_foomini_android_audio_UsbExclusiveDacManager_nativeSetVolume(
    JNIEnv*, jobject, jfloat gain, jboolean fixedBitPerfect) {
    gEngine.softwareGain.store(gain, std::memory_order_relaxed);
    gEngine.fixedBitPerfectVolume.store(fixedBitPerfect == JNI_TRUE, std::memory_order_relaxed);
}

JNIEXPORT jlong JNICALL
Java_com_foomini_android_audio_UsbExclusiveDacManager_nativeGetFramesPlayed(JNIEnv*, jobject) {
    return static_cast<jlong>(gEngine.framesPlayed.load(std::memory_order_relaxed));
}

JNIEXPORT jint JNICALL
Java_com_foomini_android_audio_UsbExclusiveDacManager_nativeGetRingBufferedBytes(JNIEnv*, jobject) {
    return static_cast<jint>(gEngine.ring.availableRead());
}

} // extern "C"
