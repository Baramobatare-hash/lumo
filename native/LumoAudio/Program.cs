// LumoAudio — звук карты захвата напрямую через WASAPI, в обход браузерного движка.
// Протокол: на stdin приходят JSON-строки {"id":1,"cmd":"list|start|stop|volume",...},
// на stdout уходят ответы {"id":1,"ok":true,"result":...} и события {"type":"level",...}.
using System.Text;
using System.Text.Json.Nodes;
using NAudio.CoreAudioApi;
using NAudio.Wave;
using NAudio.Wave.SampleProviders;

namespace LumoAudio;

internal static class Program
{
    private static readonly object OutLock = new();
    private static StreamWriter _out = null!;
    private static Passthrough? _pt;

    private static int Main()
    {
        _out = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
        using var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));

        Send(new JsonObject { ["type"] = "ready" });

        string? line;
        while ((line = input.ReadLine()) != null)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            JsonNode? msg;
            try { msg = JsonNode.Parse(line); }
            catch { continue; }
            if (msg is null) continue;

            int id = 0;
            try { id = msg["id"]?.GetValue<int>() ?? 0; } catch { /* без id */ }

            try
            {
                var result = Handle(msg);
                var reply = new JsonObject { ["id"] = id, ["ok"] = true };
                if (result is not null) reply["result"] = result;
                Send(reply);
            }
            catch (Exception ex)
            {
                Send(new JsonObject { ["id"] = id, ["ok"] = false, ["error"] = ex.Message });
            }
        }

        // Родительское приложение закрылось
        _pt?.Dispose();
        return 0;
    }

    private static JsonNode? Handle(JsonNode msg)
    {
        var cmd = Str(msg, "cmd");
        switch (cmd)
        {
            case "list":
                return ListDevices();

            case "start":
                _pt?.Dispose();
                _pt = null;
                var opts = new PassthroughOptions(
                    CaptureId: Str(msg, "capture"),
                    RenderId: Str(msg, "render"),
                    BufferMs: Math.Clamp(Num(msg, "bufferMs", 20), 5, 200),
                    Gain: Math.Clamp(Num(msg, "gain", 0.64), 0, 2),
                    Exclusive: Bool(msg, "exclusive", false));
                var pt = new Passthrough(opts, Send);
                try
                {
                    var info = pt.Start();
                    _pt = pt;
                    return info;
                }
                catch
                {
                    pt.Dispose();
                    throw;
                }

            case "stop":
                _pt?.Dispose();
                _pt = null;
                return null;

            case "volume":
                _pt?.SetGain(Math.Clamp(Num(msg, "gain", 1), 0, 2));
                return null;

            default:
                throw new InvalidOperationException($"Неизвестная команда: {cmd}");
        }
    }

    private static JsonObject ListDevices()
    {
        using var en = new MMDeviceEnumerator();
        return new JsonObject
        {
            ["captures"] = DeviceArray(en, DataFlow.Capture),
            ["renders"] = DeviceArray(en, DataFlow.Render),
        };
    }

    private static JsonArray DeviceArray(MMDeviceEnumerator en, DataFlow flow)
    {
        string? defaultId = null;
        try
        {
            using var def = en.GetDefaultAudioEndpoint(flow, Role.Multimedia);
            defaultId = def.ID;
        }
        catch { /* нет устройства по умолчанию */ }

        var arr = new JsonArray();
        foreach (var d in en.EnumerateAudioEndPoints(flow, DeviceState.Active))
        {
            try
            {
                arr.Add(new JsonObject
                {
                    ["id"] = d.ID,
                    ["name"] = d.FriendlyName,
                    ["isDefault"] = d.ID == defaultId,
                });
            }
            catch { /* устройство пропало во время перечисления */ }
            finally { d.Dispose(); }
        }
        return arr;
    }

    internal static void Send(JsonObject o)
    {
        var text = o.ToJsonString();
        lock (OutLock)
        {
            try { _out.WriteLine(text); } catch { /* родитель закрыл канал */ }
        }
    }

    private static string? Str(JsonNode n, string key)
    {
        try { return n[key]?.GetValue<string>(); } catch { return null; }
    }

    private static double Num(JsonNode n, string key, double def)
    {
        try { return n[key]?.GetValue<double>() ?? def; } catch { return def; }
    }

    private static bool Bool(JsonNode n, string key, bool def)
    {
        try { return n[key]?.GetValue<bool>() ?? def; } catch { return def; }
    }
}

internal sealed record PassthroughOptions(string? CaptureId, string? RenderId, double BufferMs, double Gain, bool Exclusive);

/// <summary>Захват с аудиовхода карты → маленький кольцевой буфер → вывод на колонки/наушники.</summary>
internal sealed class Passthrough : IDisposable
{
    private readonly PassthroughOptions _o;
    private readonly Action<JsonObject> _send;
    private MMDeviceEnumerator? _en;
    private MMDevice? _capDev;
    private MMDevice? _renDev;
    private WasapiCapture? _capture;
    private WasapiOut? _output;
    private RingProvider? _ring;
    private System.Threading.Timer? _timer;
    private volatile bool _disposed;

    public Passthrough(PassthroughOptions o, Action<JsonObject> send)
    {
        _o = o;
        _send = send;
    }

    public JsonObject Start()
    {
        if (string.IsNullOrEmpty(_o.CaptureId)) throw new InvalidOperationException("Не выбран аудиовход");

        _en = new MMDeviceEnumerator();
        _capDev = _en.GetDevice(_o.CaptureId);
        _renDev = string.IsNullOrEmpty(_o.RenderId)
            ? _en.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia)
            : _en.GetDevice(_o.RenderId);

        // Захват: событийный режим, буфер 10 мс (минимум для общего режима WASAPI)
        _capture = new WasapiCapture(_capDev, true, 10);
        var cf = _capture.WaveFormat;

        _ring = new RingProvider(cf, _o.BufferMs) { Gain = (float)_o.Gain };
        var ring = _ring;
        _capture.DataAvailable += (_, e) =>
        {
            if (e.BytesRecorded > 0) ring.Write(e.Buffer, e.BytesRecorded);
        };
        _capture.RecordingStopped += (_, e) =>
        {
            if (_disposed) return;
            _send(new JsonObject { ["type"] = "stopped", ["reason"] = e.Exception?.Message ?? "Аудиовход отключился" });
        };

        int renderRate;
        using (var probe = _renDev.AudioClient) renderRate = probe.MixFormat.SampleRate;

        ISampleProvider chain = ring;
        if (renderRate != cf.SampleRate) chain = new WdlResamplingSampleProvider(chain, renderRate);
        var waveChain = new SampleToWaveProvider(chain);

        // Вывод: эксклюзивный режим (если попросили и устройство позволяет), иначе общий 10 мс
        bool exclusive = false;
        if (_o.Exclusive)
        {
            try
            {
                _output = new WasapiOut(_renDev, AudioClientShareMode.Exclusive, true, 5);
                _output.Init(waveChain);
                exclusive = true;
            }
            catch
            {
                try { _output?.Dispose(); } catch { /* ignore */ }
                _output = null;
            }
        }
        if (_output is null)
        {
            _output = new WasapiOut(_renDev, AudioClientShareMode.Shared, true, 10);
            _output.Init(waveChain);
        }
        _output.PlaybackStopped += (_, e) =>
        {
            if (_disposed || e.Exception is null) return;
            _send(new JsonObject { ["type"] = "stopped", ["reason"] = e.Exception.Message });
        };

        _capture.StartRecording();
        try
        {
            _output.Play();
        }
        catch when (exclusive)
        {
            // Эксклюзивный режим не завёлся — откатываемся в общий
            try { _output.Dispose(); } catch { /* ignore */ }
            _output = new WasapiOut(_renDev, AudioClientShareMode.Shared, true, 10);
            _output.Init(waveChain);
            _output.Play();
            exclusive = false;
        }

        _timer = new System.Threading.Timer(_ =>
        {
            if (_disposed) return;
            _send(new JsonObject
            {
                ["type"] = "level",
                ["v"] = Math.Round(ring.TakePeak(), 3),
                ["bufferedMs"] = Math.Round(ring.BufferedMs, 1),
                ["underruns"] = ring.Underruns,
            });
        }, null, 50, 50);

        return new JsonObject
        {
            ["captureName"] = _capDev.FriendlyName,
            ["renderName"] = _renDev.FriendlyName,
            ["captureRate"] = cf.SampleRate,
            ["renderRate"] = renderRate,
            ["channels"] = cf.Channels,
            ["bits"] = cf.BitsPerSample,
            ["exclusive"] = exclusive,
            ["bufferMs"] = _o.BufferMs,
        };
    }

    public void SetGain(double gain)
    {
        if (_ring is not null) _ring.Gain = (float)gain;
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        try { _timer?.Dispose(); } catch { /* ignore */ }
        try { _capture?.Dispose(); } catch { /* ignore */ }
        try { _output?.Dispose(); } catch { /* ignore */ }
        try { _capDev?.Dispose(); } catch { /* ignore */ }
        try { _renDev?.Dispose(); } catch { /* ignore */ }
        try { _en?.Dispose(); } catch { /* ignore */ }
    }
}

/// <summary>
/// Кольцевой буфер стерео-сэмплов с удержанием задержки: если часы карты и звуковой
/// идут чуть по-разному, лишнее накопление сбрасывается, и задержка не растёт со временем.
/// </summary>
internal sealed class RingProvider : ISampleProvider
{
    private static readonly Guid IeeeFloatSubtype = new("00000003-0000-0010-8000-00aa00389b71");

    private readonly object _lock = new();
    private readonly float[] _buf;
    private int _read;
    private int _write;
    private int _count;

    private readonly int _rate;
    private readonly int _target;     // целевое заполнение, в float (стерео)
    private readonly int _tolerance;  // сколько «лишнего» терпим, прежде чем подрезать
    private bool _priming = true;

    private int _windowMin = int.MaxValue;
    private int _windowFrames;

    private float _gain;
    private float _peak;

    private readonly int _srcChannels;
    private readonly int _srcBytes;
    private readonly bool _srcFloat;

    public WaveFormat WaveFormat { get; }
    public float Gain { get; set; } = 1f;
    public int Underruns { get; private set; }

    public RingProvider(WaveFormat source, double bufferMs)
    {
        _rate = source.SampleRate;
        _srcChannels = Math.Max(1, source.Channels);
        _srcBytes = Math.Max(1, source.BitsPerSample / 8);
        _srcFloat = source.Encoding == WaveFormatEncoding.IeeeFloat
                    || (source is WaveFormatExtensible ext && ext.SubFormat == IeeeFloatSubtype);

        WaveFormat = WaveFormat.CreateIeeeFloatWaveFormat(_rate, 2);
        _buf = new float[_rate * 2]; // 1 секунда запаса
        _target = Math.Max(2, (int)(_rate * bufferMs / 1000.0)) * 2;
        _tolerance = Math.Max(2, (int)(_rate * 0.006)) * 2; // 6 мс
    }

    public double BufferedMs
    {
        get { lock (_lock) return _count / 2 * 1000.0 / _rate; }
    }

    public float TakePeak()
    {
        lock (_lock)
        {
            var p = _peak;
            _peak = 0;
            return p;
        }
    }

    private float Sample(byte[] b, int off)
    {
        if (_srcFloat && _srcBytes == 4) return BitConverter.ToSingle(b, off);
        return _srcBytes switch
        {
            2 => BitConverter.ToInt16(b, off) / 32768f,
            3 => ((b[off] | (b[off + 1] << 8) | ((sbyte)b[off + 2] << 16))) / 8388608f,
            4 => BitConverter.ToInt32(b, off) / 2147483648f,
            8 when _srcFloat => (float)BitConverter.ToDouble(b, off),
            _ => 0f,
        };
    }

    public void Write(byte[] data, int bytes)
    {
        int frameBytes = _srcBytes * _srcChannels;
        int frames = bytes / frameBytes;
        lock (_lock)
        {
            for (int f = 0; f < frames; f++)
            {
                int off = f * frameBytes;
                float l = Sample(data, off);
                float r = _srcChannels > 1 ? Sample(data, off + _srcBytes) : l;

                float a = Math.Max(Math.Abs(l), Math.Abs(r));
                if (a > _peak) _peak = a;

                if (_count + 2 > _buf.Length)
                {
                    // переполнение (вывод завис) — выкидываем самое старое
                    _read = (_read + 2) % _buf.Length;
                    _count -= 2;
                }
                _buf[_write] = l;
                _buf[(_write + 1) % _buf.Length] = r;
                _write = (_write + 2) % _buf.Length;
                _count += 2;
            }
        }
    }

    public int Read(float[] buffer, int offset, int count)
    {
        lock (_lock)
        {
            if (_priming)
            {
                if (_count >= _target) _priming = false;
                else
                {
                    Array.Clear(buffer, offset, count);
                    return count;
                }
            }

            int n = Math.Min(count, _count);
            n -= n % 2;
            float target = Gain;
            for (int i = 0; i < n; i += 2)
            {
                _gain += (target - _gain) * 0.004f; // плавная громкость без щелчков
                buffer[offset + i] = _buf[_read] * _gain;
                buffer[offset + i + 1] = _buf[(_read + 1) % _buf.Length] * _gain;
                _read = (_read + 2) % _buf.Length;
            }
            _count -= n;

            if (n < count)
            {
                Array.Clear(buffer, offset + n, count - n);
                _priming = true;
                Underruns++;
            }

            // Раз в ~0.5 с смотрим минимальное заполнение: если стабильно больше цели — подрезаем
            if (_count < _windowMin) _windowMin = _count;
            _windowFrames += count / 2;
            if (_windowFrames >= _rate / 2)
            {
                if (!_priming && _windowMin != int.MaxValue && _windowMin > _target + _tolerance)
                {
                    int drop = _windowMin - _target;
                    drop -= drop % 2;
                    _read = (_read + drop) % _buf.Length;
                    _count -= drop;
                }
                _windowMin = int.MaxValue;
                _windowFrames = 0;
            }
        }
        return count;
    }
}
