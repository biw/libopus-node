// opus_encoder.cpp – N‑API C++ wrapper around libopus
// Rewritten with proper error propagation, memory management and safety checks.
// Build this as part of the node‑gyp addon (binding name: opus).

#include <napi.h>
#include <cmath>
#include <cstring>
#include <vector>
#include "../libopus/opus/include/opus.h"

// -----------------------------------------------------------------------------
// Constants (keep in sync with your JavaScript layer)
// -----------------------------------------------------------------------------
static constexpr int MAX_FRAME_SIZE = 5760;  // 120 ms @ 48 kHz mono
static constexpr int MAX_PACKET_SIZE = 1276; // per Opus spec
static constexpr int MAX_FRAME_DURATION_MS = 120;
static constexpr int MAX_ENCODE_FRAME_DURATION_MS = 60;

static int MaxFrameSizeForRate(opus_int32 rate)
{
  return rate * MAX_FRAME_DURATION_MS / 1000;
}

static int SamplesPer2Point5ms(opus_int32 rate)
{
  return rate / 400;
}

static bool IsValidEncodeFrameSize(opus_int32 rate, int frameSize)
{
  const int samplesPer2Point5ms = SamplesPer2Point5ms(rate);
  if (frameSize < samplesPer2Point5ms || frameSize % samplesPer2Point5ms != 0)
    return false;

  switch (frameSize / samplesPer2Point5ms)
  {
  case 1:  // 2.5 ms
  case 2:  // 5 ms
  case 4:  // 10 ms
  case 8:  // 20 ms
  case 16: // 40 ms
  case 24: // 60 ms
    return true;
  default:
    return false;
  }
}

// -----------------------------------------------------------------------------
// Utility: translate libopus error codes to strings
// -----------------------------------------------------------------------------
static const char *StrError(int code)
{
  switch (code)
  {
  case OPUS_OK:
    return "OK";
  case OPUS_BAD_ARG:
    return "One or more invalid/out‑of‑range arguments";
  case OPUS_BUFFER_TOO_SMALL:
    return "Buffer too small";
  case OPUS_INTERNAL_ERROR:
    return "Internal libopus error";
  case OPUS_INVALID_PACKET:
    return "Corrupted compressed data";
  case OPUS_UNIMPLEMENTED:
    return "Invalid/unsupported request";
  case OPUS_INVALID_STATE:
    return "Encoder/decoder in invalid state";
  case OPUS_ALLOC_FAIL:
    return "Memory allocation failed";
  default:
    return "Unknown libopus error";
  }
}

// -----------------------------------------------------------------------------
// OpusEncoder class – JS visible
// -----------------------------------------------------------------------------
class OpusEncoderWrap : public Napi::ObjectWrap<OpusEncoderWrap>
{
public:
  static Napi::Object Init(Napi::Env env, Napi::Object exports);
  OpusEncoderWrap(const Napi::CallbackInfo &);
  ~OpusEncoderWrap();

private:
  // JS‑exposed methods
  Napi::Value Encode(const Napi::CallbackInfo &);
  Napi::Value EncodeFloat(const Napi::CallbackInfo &);
  Napi::Value Decode(const Napi::CallbackInfo &);
  Napi::Value DecodeFloat(const Napi::CallbackInfo &);
  Napi::Value ApplyEncoderCTL(const Napi::CallbackInfo &);
  Napi::Value ApplyDecoderCTL(const Napi::CallbackInfo &);
  Napi::Value SetBitrate(const Napi::CallbackInfo &);
  Napi::Value GetBitrate(const Napi::CallbackInfo &);

  // Helpers
  int EnsureEncoder();
  int EnsureDecoder();

  // Members
  opus_int32 rate_{0};
  int channels_{0};
  int application_{OPUS_APPLICATION_AUDIO};
  OpusEncoder *enc_{nullptr};
  OpusDecoder *dec_{nullptr};
  opus_int16 *outPcm_{nullptr};     // MAX_FRAME_SIZE * channels_
  float *outPcmFloat_{nullptr};     // MAX_FRAME_SIZE * channels_
  unsigned char *outOpus_{nullptr}; // MAX_PACKET_SIZE
};

// -----------------------------------------------------------------------------
// Constructor / destructor
// -----------------------------------------------------------------------------
OpusEncoderWrap::OpusEncoderWrap(const Napi::CallbackInfo &info) : Napi::ObjectWrap<OpusEncoderWrap>(info)
{
  if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsNumber())
  {
    Napi::TypeError::New(info.Env(), "Expected (rate: number, channels: number)").ThrowAsJavaScriptException();
    return;
  }

  rate_ = info[0].ToNumber().Int32Value();
  channels_ = info[1].ToNumber().Int32Value();

  outPcm_ = new opus_int16[channels_ * MAX_FRAME_SIZE]();
  outPcmFloat_ = new float[channels_ * MAX_FRAME_SIZE]();
  outOpus_ = new unsigned char[MAX_PACKET_SIZE]();
}

OpusEncoderWrap::~OpusEncoderWrap()
{
  if (enc_)
    opus_encoder_destroy(enc_);
  if (dec_)
    opus_decoder_destroy(dec_);
  delete[] outPcm_;
  delete[] outPcmFloat_;
  delete[] outOpus_;
}

// -----------------------------------------------------------------------------
// Lazy init helpers
// -----------------------------------------------------------------------------
int OpusEncoderWrap::EnsureEncoder()
{
  if (enc_)
    return OPUS_OK;
  int err;
  OpusEncoder *tmp = opus_encoder_create(rate_, channels_, application_, &err);
  if (err == OPUS_OK)
    enc_ = tmp; // keep null on failure
  return err;
}

int OpusEncoderWrap::EnsureDecoder()
{
  if (dec_)
    return OPUS_OK;
  int err;
  OpusDecoder *tmp = opus_decoder_create(rate_, channels_, &err);
  if (err == OPUS_OK)
    dec_ = tmp;
  return err;
}

// -----------------------------------------------------------------------------
// Encode PCM -> Opus packet (returns Buffer)
// -----------------------------------------------------------------------------
Napi::Value OpusEncoderWrap::Encode(const Napi::CallbackInfo &info)
{
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsBuffer())
  {
    Napi::TypeError::New(env, "Argument must be a Buffer containing 16‑bit PCM").ThrowAsJavaScriptException();
    return env.Null();
  }

  if (EnsureEncoder() != OPUS_OK)
  {
    Napi::Error::New(env, "Failed to create libopus encoder (bad params?)").ThrowAsJavaScriptException();
    return env.Null();
  }

  Napi::Buffer<char> buf = info[0].As<Napi::Buffer<char>>();
  if (buf.Length() % (2 * channels_) != 0)
  {
    Napi::RangeError::New(env, "PCM buffer length must be multiple of (channels*2 bytes)").ThrowAsJavaScriptException();
    return env.Null();
  }

  const opus_int16 *pcm = reinterpret_cast<const opus_int16 *>(buf.Data());
  int frameSize = buf.Length() / 2 / channels_;
  if (frameSize > MAX_FRAME_SIZE)
  {
    Napi::RangeError::New(env, "Frame exceeds MAX_FRAME_SIZE").ThrowAsJavaScriptException();
    return env.Null();
  }

  int clen = opus_encode(enc_, pcm, frameSize, outOpus_, MAX_PACKET_SIZE);
  if (clen < 0)
  {
    Napi::Error::New(env, StrError(clen)).ThrowAsJavaScriptException();
    return env.Null();
  }

  return Napi::Buffer<char>::Copy(env, reinterpret_cast<char *>(outOpus_), clen);
}

// -----------------------------------------------------------------------------
// Encode 32-bit float PCM -> Opus packet (returns Buffer)
// -----------------------------------------------------------------------------
Napi::Value OpusEncoderWrap::EncodeFloat(const Napi::CallbackInfo &info)
{
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsBuffer())
  {
    Napi::TypeError::New(env, "Argument must be a Buffer containing 32-bit float PCM").ThrowAsJavaScriptException();
    return env.Null();
  }

  if (EnsureEncoder() != OPUS_OK)
  {
    Napi::Error::New(env, "Failed to create libopus encoder (bad params?)").ThrowAsJavaScriptException();
    return env.Null();
  }

  Napi::Buffer<unsigned char> buf = info[0].As<Napi::Buffer<unsigned char>>();
  const size_t bytesPerFrame = sizeof(float) * static_cast<size_t>(channels_);
  if (buf.Length() == 0)
  {
    Napi::RangeError::New(env, "Float PCM buffer must contain at least one frame").ThrowAsJavaScriptException();
    return env.Null();
  }
  if (buf.Length() % bytesPerFrame != 0)
  {
    Napi::RangeError::New(env, "Float PCM buffer length must be a multiple of (channels*4 bytes)").ThrowAsJavaScriptException();
    return env.Null();
  }

  const size_t frameSize = buf.Length() / bytesPerFrame;
  const size_t maxEncodeFrameSize = static_cast<size_t>(rate_) * MAX_ENCODE_FRAME_DURATION_MS / 1000;
  if (frameSize > maxEncodeFrameSize)
  {
    Napi::RangeError::New(env, "Float PCM frame exceeds the maximum 60 ms Opus encode duration").ThrowAsJavaScriptException();
    return env.Null();
  }
  if (!IsValidEncodeFrameSize(rate_, static_cast<int>(frameSize)))
  {
    Napi::RangeError::New(env, "Float PCM frame size must be one of 2.5, 5, 10, 20, 40, or 60 ms").ThrowAsJavaScriptException();
    return env.Null();
  }

  // Buffer data is byte-aligned, not necessarily float-aligned (for example,
  // Buffer#subarray(1)). Copy it before reading floats to avoid undefined
  // behavior on architectures that require aligned float access.
  std::vector<float> pcm(frameSize * static_cast<size_t>(channels_));
  std::memcpy(pcm.data(), buf.Data(), buf.Length());
  for (float sample : pcm)
  {
    if (!std::isfinite(sample))
    {
      Napi::RangeError::New(env, "Float PCM samples must be finite").ThrowAsJavaScriptException();
      return env.Null();
    }
  }

  int clen = opus_encode_float(enc_, pcm.data(), static_cast<int>(frameSize), outOpus_, MAX_PACKET_SIZE);
  if (clen < 0)
  {
    Napi::Error::New(env, StrError(clen)).ThrowAsJavaScriptException();
    return env.Null();
  }
  if (clen == 0)
  {
    Napi::Error::New(env, "libopus encoder produced an empty packet").ThrowAsJavaScriptException();
    return env.Null();
  }

  return Napi::Buffer<char>::Copy(env, reinterpret_cast<char *>(outOpus_), clen);
}

// -----------------------------------------------------------------------------
// Decode Opus packet -> PCM buffer
// -----------------------------------------------------------------------------
Napi::Value OpusEncoderWrap::Decode(const Napi::CallbackInfo &info)
{
  Napi::Env env = info.Env();
  if (info.Length() < 1 || (!info[0].IsBuffer() && !info[0].IsNull()))
  {
    Napi::TypeError::New(env, "Argument must be a Buffer or null for packet loss concealment").ThrowAsJavaScriptException();
    return env.Null();
  }

  if (EnsureDecoder() != OPUS_OK)
  {
    Napi::Error::New(env, "Failed to create libopus decoder").ThrowAsJavaScriptException();
    return env.Null();
  }

  const bool packetLoss = info[0].IsNull();
  bool decodeFec = false;
  bool hasFrameSize = false;
  int frameSize = MaxFrameSizeForRate(rate_);

  if (info.Length() > 1 && !info[1].IsUndefined())
  {
    if (!info[1].IsObject() || info[1].IsNull() || info[1].IsBuffer())
    {
      Napi::TypeError::New(env, "Decode options must be an object").ThrowAsJavaScriptException();
      return env.Null();
    }

    Napi::Object options = info[1].As<Napi::Object>();
    if (options.Has("fec"))
    {
      Napi::Value fec = options.Get("fec");
      if (!fec.IsUndefined())
      {
        if (!fec.IsBoolean())
        {
          Napi::TypeError::New(env, "options.fec must be a boolean").ThrowAsJavaScriptException();
          return env.Null();
        }
        decodeFec = fec.As<Napi::Boolean>().Value();
      }
    }

    if (options.Has("frameSize"))
    {
      Napi::Value requestedFrameSize = options.Get("frameSize");
      if (!requestedFrameSize.IsUndefined())
      {
        if (!requestedFrameSize.IsNumber())
        {
          Napi::TypeError::New(env, "options.frameSize must be a number").ThrowAsJavaScriptException();
          return env.Null();
        }

        double value = requestedFrameSize.As<Napi::Number>().DoubleValue();
        int maxFrameSize = MaxFrameSizeForRate(rate_);
        if (!std::isfinite(value) || std::floor(value) != value || value < 1 || value > maxFrameSize)
        {
          Napi::RangeError::New(env, "options.frameSize must be an integer between 1 and the maximum 120 ms frame size").ThrowAsJavaScriptException();
          return env.Null();
        }
        frameSize = static_cast<int>(value);
        hasFrameSize = true;
      }
    }
  }

  if (packetLoss && decodeFec)
  {
    Napi::TypeError::New(env, "FEC decoding requires a packet Buffer").ThrowAsJavaScriptException();
    return env.Null();
  }

  if ((packetLoss || decodeFec) && !hasFrameSize)
  {
    Napi::TypeError::New(env, "options.frameSize is required when decoding FEC or packet loss concealment").ThrowAsJavaScriptException();
    return env.Null();
  }

  if (packetLoss || decodeFec)
  {
    int samplesPer2Point5ms = SamplesPer2Point5ms(rate_);
    if (frameSize % samplesPer2Point5ms != 0)
    {
      Napi::RangeError::New(env, "options.frameSize must be a multiple of 2.5 ms when decoding FEC or packet loss concealment").ThrowAsJavaScriptException();
      return env.Null();
    }
  }

  const unsigned char *data = nullptr;
  opus_int32 length = 0;
  if (!packetLoss)
  {
    Napi::Buffer<unsigned char> buf = info[0].As<Napi::Buffer<unsigned char>>();
    data = buf.Data();
    length = static_cast<opus_int32>(buf.Length());
  }

  int dlen = opus_decode(dec_, data, length, outPcm_, frameSize, decodeFec ? 1 : 0);
  if (dlen < 0)
  {
    Napi::Error::New(env, StrError(dlen)).ThrowAsJavaScriptException();
    return env.Null();
  }

  size_t bytes = static_cast<size_t>(dlen) * channels_ * sizeof(opus_int16);
  return Napi::Buffer<char>::Copy(env, reinterpret_cast<char *>(outPcm_), bytes);
}

// -----------------------------------------------------------------------------
// Decode Opus packet -> 32-bit float PCM buffer
// -----------------------------------------------------------------------------
Napi::Value OpusEncoderWrap::DecodeFloat(const Napi::CallbackInfo &info)
{
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsBuffer())
  {
    Napi::TypeError::New(env, "Argument must be a Buffer").ThrowAsJavaScriptException();
    return env.Null();
  }

  if (EnsureDecoder() != OPUS_OK)
  {
    Napi::Error::New(env, "Failed to create libopus decoder").ThrowAsJavaScriptException();
    return env.Null();
  }

  Napi::Buffer<unsigned char> buf = info[0].As<Napi::Buffer<unsigned char>>();
  int dlen = opus_decode_float(dec_, buf.Data(), buf.Length(), outPcmFloat_, MAX_FRAME_SIZE, 0);
  if (dlen < 0)
  {
    Napi::Error::New(env, StrError(dlen)).ThrowAsJavaScriptException();
    return env.Null();
  }

  size_t bytes = static_cast<size_t>(dlen) * channels_ * sizeof(float);
  return Napi::Buffer<char>::Copy(env, reinterpret_cast<char *>(outPcmFloat_), bytes);
}

// -----------------------------------------------------------------------------
// CTL helpers (encoder / decoder generic)
// -----------------------------------------------------------------------------
Napi::Value OpusEncoderWrap::ApplyEncoderCTL(const Napi::CallbackInfo &info)
{
  Napi::Env env = info.Env();
  if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsNumber())
  {
    Napi::TypeError::New(env, "Expected (ctl: number, value: number)").ThrowAsJavaScriptException();
    return env.Null();
  }

  if (EnsureEncoder() != OPUS_OK)
  {
    Napi::Error::New(env, "Encoder not initialised").ThrowAsJavaScriptException();
    return env.Null();
  }

  int ctl = info[0].ToNumber().Int32Value();
  int value = info[1].ToNumber().Int32Value();
  int rc = opus_encoder_ctl(enc_, ctl, value);
  if (rc != OPUS_OK)
  {
    Napi::Error::New(env, StrError(rc)).ThrowAsJavaScriptException();
    return env.Null();
  }
  return Napi::Number::New(env, rc);
}

Napi::Value OpusEncoderWrap::ApplyDecoderCTL(const Napi::CallbackInfo &info)
{
  Napi::Env env = info.Env();
  if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsNumber())
  {
    Napi::TypeError::New(env, "Expected (ctl: number, value: number)").ThrowAsJavaScriptException();
    return env.Null();
  }

  if (EnsureDecoder() != OPUS_OK)
  {
    Napi::Error::New(env, "Decoder not initialised").ThrowAsJavaScriptException();
    return env.Null();
  }

  int ctl = info[0].ToNumber().Int32Value();
  int value = info[1].ToNumber().Int32Value();
  int rc = opus_decoder_ctl(dec_, ctl, value);
  if (rc != OPUS_OK)
  {
    Napi::Error::New(env, StrError(rc)).ThrowAsJavaScriptException();
    return env.Null();
  }
  return Napi::Number::New(env, rc);
}

// -----------------------------------------------------------------------------
// Set / get bitrate with proper error propagation
// -----------------------------------------------------------------------------
Napi::Value OpusEncoderWrap::SetBitrate(const Napi::CallbackInfo &info)
{
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsNumber())
  {
    Napi::TypeError::New(env, "Expected bitrate (number)").ThrowAsJavaScriptException();
    return env.Null();
  }

  int bitrate = info[0].ToNumber().Int32Value();
  if (EnsureEncoder() != OPUS_OK)
  {
    Napi::Error::New(env, "Encoder not initialised").ThrowAsJavaScriptException();
    return env.Null();
  }

  int rc = opus_encoder_ctl(enc_, OPUS_SET_BITRATE(bitrate));
  if (rc != OPUS_OK)
  {
    Napi::Error::New(env, StrError(rc)).ThrowAsJavaScriptException();
    return env.Null();
  }
  return Napi::Number::New(env, rc);
}

Napi::Value OpusEncoderWrap::GetBitrate(const Napi::CallbackInfo &info)
{
  Napi::Env env = info.Env();
  if (EnsureEncoder() != OPUS_OK)
  {
    Napi::Error::New(env, "Encoder not initialised").ThrowAsJavaScriptException();
    return env.Null();
  }

  opus_int32 br = 0;
  int rc = opus_encoder_ctl(enc_, OPUS_GET_BITRATE(&br));
  if (rc != OPUS_OK)
  {
    Napi::Error::New(env, StrError(rc)).ThrowAsJavaScriptException();
    return env.Null();
  }
  return Napi::Number::New(env, br);
}

// -----------------------------------------------------------------------------
// JS class registration
// -----------------------------------------------------------------------------
Napi::Object OpusEncoderWrap::Init(Napi::Env env, Napi::Object exports)
{
  Napi::Function ctor = Napi::ObjectWrap<OpusEncoderWrap>::DefineClass(env, "OpusEncoder", {
                                                                                               InstanceMethod("encode", &OpusEncoderWrap::Encode),
                                                                                               InstanceMethod("encodeFloat", &OpusEncoderWrap::EncodeFloat),
                                                                                               InstanceMethod("decode", &OpusEncoderWrap::Decode),
                                                                                               InstanceMethod("decodeFloat", &OpusEncoderWrap::DecodeFloat),
                                                                                               InstanceMethod("applyEncoderCTL", &OpusEncoderWrap::ApplyEncoderCTL),
                                                                                               InstanceMethod("applyDecoderCTL", &OpusEncoderWrap::ApplyDecoderCTL),
                                                                                               InstanceMethod("setBitrate", &OpusEncoderWrap::SetBitrate),
                                                                                               InstanceMethod("getBitrate", &OpusEncoderWrap::GetBitrate),
                                                                                           });
  exports.Set("OpusEncoder", ctor);
  return exports;
}

// -----------------------------------------------------------------------------
// Addon entry point
// -----------------------------------------------------------------------------
Napi::Object InitAll(Napi::Env env, Napi::Object exports)
{
  return OpusEncoderWrap::Init(env, exports);
}

// instead of NODE_API_MODULE(opus, InitAll)
NODE_API_MODULE(NODE_GYP_MODULE_NAME, InitAll)
