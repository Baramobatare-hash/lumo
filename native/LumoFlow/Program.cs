// LumoFlow — расчёт движения между кадрами на аппаратном блоке NVIDIA (Optical Flow SDK, интерфейс CUDA).
// Lumo присылает серые кадры по stdin, модуль помнит прошлый кадр и отдаёт движение в обе стороны по stdout.
//
// Запрос (16 байт + кадр):  'LFQ1' | u32 id | u16 w | u16 h | u8 perf (5/10/20) | u8 флаги (1 — без подсказок от прошлой пары, 2 — начать заново) | u16 0 | w*h байт яркости
// Ответ (24 байта + данные): 'LFR1' | u32 id | u32 kind | u32 len | u16 ow | u16 oh | f32 мс | данные
//   kind 0 — движение: прямое (прошлый→новый) и обратное, по ow*oh пар int16 (S10.5, пиксели входного кадра),
//            сетка 2: ow = ceil(w/2), oh = ceil(h/2)
//   kind 1 — сведения о видеокарте (текст), kind 2 — ошибка (текст), kind 3 — кадр запомнен, пары ещё нет
using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;

namespace LumoFlow;

static class Cu
{
    [DllImport("nvcuda.dll")] public static extern int cuInit(uint flags);
    [DllImport("nvcuda.dll")] public static extern int cuDeviceGet(out int dev, int ordinal);
    [DllImport("nvcuda.dll")] public static extern int cuDeviceGetName(byte[] name, int len, int dev);
    [DllImport("nvcuda.dll")] public static extern int cuCtxCreate_v2(out IntPtr ctx, uint flags, int dev);
    [DllImport("nvcuda.dll")] public static extern int cuCtxSynchronize();
    [DllImport("nvcuda.dll")] public static extern int cuMemcpy2D_v2(ref Memcpy2D p);

    [StructLayout(LayoutKind.Sequential)]
    public struct Memcpy2D
    {
        public UIntPtr srcXInBytes, srcY;
        public int srcMemoryType;
        public IntPtr srcHost;
        public ulong srcDevice;
        public IntPtr srcArray;
        public UIntPtr srcPitch;
        public UIntPtr dstXInBytes, dstY;
        public int dstMemoryType;
        public IntPtr dstHost;
        public ulong dstDevice;
        public IntPtr dstArray;
        public UIntPtr dstPitch;
        public UIntPtr WidthInBytes, Height;
    }
    public const int HOST = 1, DEVICE = 2;

    public static void Check(int r, string what)
    {
        if (r != 0) throw new Exception($"CUDA {what}: код {r}");
    }

    public static unsafe void Upload(byte[] src, int w, int h, ulong dst, uint dstPitch)
    {
        fixed (byte* p = src)
        {
            var m = new Memcpy2D
            {
                srcMemoryType = HOST, srcHost = (IntPtr)p, srcPitch = (UIntPtr)(uint)w,
                dstMemoryType = DEVICE, dstDevice = dst, dstPitch = (UIntPtr)dstPitch,
                WidthInBytes = (UIntPtr)(uint)w, Height = (UIntPtr)(uint)h,
            };
            Check(cuMemcpy2D_v2(ref m), "upload");
        }
    }

    public static unsafe void Download(ulong src, uint srcPitch, byte[] dst, int rowBytes, int h)
    {
        fixed (byte* p = dst)
        {
            var m = new Memcpy2D
            {
                srcMemoryType = DEVICE, srcDevice = src, srcPitch = (UIntPtr)srcPitch,
                dstMemoryType = HOST, dstHost = (IntPtr)p, dstPitch = (UIntPtr)(uint)rowBytes,
                WidthInBytes = (UIntPtr)(uint)rowBytes, Height = (UIntPtr)(uint)h,
            };
            Check(cuMemcpy2D_v2(ref m), "download");
        }
    }
}

static class Of
{
    [DllImport("nvofapi64.dll")] public static extern int NvOFAPICreateInstanceCuda(uint apiVer, out FnList list);
    [DllImport("nvofapi64.dll")] public static extern int NvOFGetMaxSupportedApiVersion(out uint version);

    public const uint API_VERSION = (2 << 4) | 0;

    [StructLayout(LayoutKind.Sequential)]
    public struct FnList
    {
        public IntPtr nvCreateOpticalFlowCuda, nvOFInit, nvOFCreateGPUBufferCuda, nvOFGPUBufferGetCUarray,
            nvOFGPUBufferGetCUdeviceptr, nvOFGPUBufferGetStrideInfo, nvOFSetIOCudaStreams, nvOFExecute,
            nvOFDestroyGPUBufferCuda, nvOFDestroy, nvOFGetLastError, nvOFGetCaps;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct InitParams
    {
        public uint width, height;
        public int outGridSize, hintGridSize, mode, perfLevel, enableExternalHints, enableOutputCost;
        public IntPtr hPrivData;
        public int disparityRange, enableRoi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct BufDesc { public uint width, height; public int bufferUsage, bufferFormat; }

    [StructLayout(LayoutKind.Sequential)]
    public struct StrideInfo { public uint sx0, sy0, sx1, sy1, sx2, sy2, numPlanes; }

    [StructLayout(LayoutKind.Sequential)]
    public struct ExecIn
    {
        public IntPtr inputFrame, referenceFrame, externalHints;
        public int disableTemporalHints;
        public uint padding;
        public IntPtr hPrivData;
        public uint padding2, numRois;
        public IntPtr roiData;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct ExecOut { public IntPtr outputBuffer, outputCostBuffer, hPrivData; }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)] public delegate int DCreate(IntPtr ctx, out IntPtr hOf);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] public delegate int DInit(IntPtr hOf, ref InitParams p);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] public delegate int DCreateBuf(IntPtr hOf, ref BufDesc d, int type, out IntPtr buf);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] public delegate ulong DGetDevPtr(IntPtr buf);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] public delegate int DGetStride(IntPtr buf, out StrideInfo s);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] public delegate int DExecute(IntPtr hOf, ref ExecIn i, ref ExecOut o);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] public delegate int DDestroy(IntPtr h);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] public delegate int DLastError(IntPtr hOf, byte[] err, ref uint size);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] public delegate int DGetCaps(IntPtr hOf, int cap, uint[] vals, out uint size);

    public static DCreate Create; public static DInit Init; public static DCreateBuf CreateBuf; public static DGetDevPtr GetDevPtr;
    public static DGetStride GetStride; public static DExecute Execute; public static DDestroy Destroy, DestroyBuf;
    public static DLastError LastError; public static DGetCaps GetCaps;

    public static void Load()
    {
        int r = NvOFAPICreateInstanceCuda(API_VERSION, out var f);
        if (r != 0) throw new Exception($"NvOFAPICreateInstanceCuda: код {r}");
        T G<T>(IntPtr p) where T : Delegate => Marshal.GetDelegateForFunctionPointer<T>(p);
        Create = G<DCreate>(f.nvCreateOpticalFlowCuda); Init = G<DInit>(f.nvOFInit);
        CreateBuf = G<DCreateBuf>(f.nvOFCreateGPUBufferCuda); GetDevPtr = G<DGetDevPtr>(f.nvOFGPUBufferGetCUdeviceptr);
        GetStride = G<DGetStride>(f.nvOFGPUBufferGetStrideInfo); Execute = G<DExecute>(f.nvOFExecute);
        DestroyBuf = G<DDestroy>(f.nvOFDestroyGPUBufferCuda); Destroy = G<DDestroy>(f.nvOFDestroy);
        LastError = G<DLastError>(f.nvOFGetLastError); GetCaps = G<DGetCaps>(f.nvOFGetCaps);
    }

    public static string Err(IntPtr h)
    {
        var b = new byte[256]; uint n = (uint)b.Length;
        try { LastError(h, b, ref n); } catch { return ""; }
        return Encoding.ASCII.GetString(b, 0, (int)Math.Min(n, (uint)b.Length)).TrimEnd('\0');
    }

    public static void Check(IntPtr h, int r, string what)
    {
        if (r != 0) throw new Exception($"NVOF {what}: код {r} {Err(h)}");
    }

    public static uint[] Caps(IntPtr h, int cap)
    {
        if (GetCaps(h, cap, null, out uint n) != 0 || n == 0) return new uint[0];
        var v = new uint[n];
        GetCaps(h, cap, v, out n);
        return v;
    }
}

/// <summary>Один сеанс расчёта движения: входные буферы, выходной буфер, своя история (temporal hints).</summary>
sealed class Session : IDisposable
{
    public readonly int W, H, Grid, OW, OH;
    readonly IntPtr hOf, bufA, bufB, bufOut;
    readonly ulong pA, pB, pOut;
    readonly uint sA, sB, sOut;

    public Session(IntPtr ctx, int w, int h, int grid, int perf)
    {
        W = w; H = h; Grid = grid; OW = (w + grid - 1) / grid; OH = (h + grid - 1) / grid;
        Of.Check(IntPtr.Zero, Of.Create(ctx, out hOf), "create");
        var ip = new Of.InitParams
        {
            width = (uint)w, height = (uint)h, outGridSize = grid, hintGridSize = 0,
            mode = 1, perfLevel = perf, enableExternalHints = 0, enableOutputCost = 0,
        };
        Of.Check(hOf, Of.Init(hOf, ref ip), "init");
        bufA = MakeBuf((uint)w, (uint)h, 1, 1, out pA, out sA);   // INPUT, GRAYSCALE8
        bufB = MakeBuf((uint)w, (uint)h, 1, 1, out pB, out sB);
        bufOut = MakeBuf((uint)OW, (uint)OH, 2, 5, out pOut, out sOut); // OUTPUT, SHORT2
    }

    IntPtr MakeBuf(uint w, uint h, int usage, int format, out ulong ptr, out uint stride)
    {
        var d = new Of.BufDesc { width = w, height = h, bufferUsage = usage, bufferFormat = format };
        Of.Check(hOf, Of.CreateBuf(hOf, ref d, 2 /* CUDEVICEPTR */, out IntPtr b), "buffer");
        ptr = Of.GetDevPtr(b);
        Of.Check(hOf, Of.GetStride(b, out var si), "stride");
        stride = si.sx0;
        return b;
    }

    /// <summary>input(p) ≈ reference(p + flow)</summary>
    public void Upload(byte[] input, byte[] reference)
    {
        Cu.Upload(input, W, H, pA, sA);
        Cu.Upload(reference, W, H, pB, sB);
    }

    public void Run(bool fresh)
    {
        var i = new Of.ExecIn { inputFrame = bufA, referenceFrame = bufB, disableTemporalHints = fresh ? 1 : 0 };
        var o = new Of.ExecOut { outputBuffer = bufOut };
        Of.Check(hOf, Of.Execute(hOf, ref i, ref o), "execute");
    }

    public byte[] Download()
    {
        var b = new byte[OW * OH * 4];
        Cu.Download(pOut, sOut, b, OW * 4, OH);
        return b;
    }

    public void Dispose()
    {
        Of.DestroyBuf(bufA); Of.DestroyBuf(bufB); Of.DestroyBuf(bufOut); Of.Destroy(hOf);
    }
}

static class Program
{
    static Stream stdout;

    static void Send(uint id, uint kind, byte[] a, byte[] b, int ow, int oh, float ms)
    {
        int len = (a?.Length ?? 0) + (b?.Length ?? 0);
        var h = new byte[24];
        Encoding.ASCII.GetBytes("LFR1").CopyTo(h, 0);
        BitConverter.GetBytes(id).CopyTo(h, 4);
        BitConverter.GetBytes(kind).CopyTo(h, 8);
        BitConverter.GetBytes((uint)len).CopyTo(h, 12);
        BitConverter.GetBytes((ushort)ow).CopyTo(h, 16);
        BitConverter.GetBytes((ushort)oh).CopyTo(h, 18);
        BitConverter.GetBytes(ms).CopyTo(h, 20);
        stdout.Write(h, 0, h.Length);
        if (a != null) stdout.Write(a, 0, a.Length);
        if (b != null) stdout.Write(b, 0, b.Length);
        stdout.Flush();
    }

    static void Text(uint id, uint kind, string s) => Send(id, kind, Encoding.UTF8.GetBytes(s), null, 0, 0, 0);

    static int Main()
    {
        stdout = Console.OpenStandardOutput();
        var stdin = Console.OpenStandardInput();
        IntPtr ctx;
        try
        {
            Cu.Check(Cu.cuInit(0), "init");
            Cu.Check(Cu.cuDeviceGet(out int dev, 0), "device");
            var nb = new byte[128]; Cu.cuDeviceGetName(nb, nb.Length, dev);
            Cu.Check(Cu.cuCtxCreate_v2(out ctx, 0, dev), "context");
            Of.Load();
            Text(0, 1, Encoding.ASCII.GetString(nb).TrimEnd('\0'));
        }
        catch (DllNotFoundException) { Text(0, 2, "нет драйвера NVIDIA с поддержкой Optical Flow"); return 2; }
        catch (Exception e) { Text(0, 2, e.Message); return 1; }

        Session fw = null, bw = null;
        int sw = 0, sh = 0, sperf = 0;
        byte[] prev = null;
        var hdr = new byte[16];
        var timer = new Stopwatch();
        while (true)
        {
            try { stdin.ReadExactly(hdr, 0, 16); }
            catch (EndOfStreamException) { break; }
            if (hdr[0] != (byte)'L' || hdr[1] != (byte)'F' || hdr[2] != (byte)'Q' || hdr[3] != (byte)'1') { Text(0, 2, "плохой запрос"); break; }
            uint id = BitConverter.ToUInt32(hdr, 4);
            int w = BitConverter.ToUInt16(hdr, 8), h = BitConverter.ToUInt16(hdr, 10);
            int perf = hdr[12]; bool fresh = (hdr[13] & 1) != 0; bool reset = (hdr[13] & 2) != 0;
            if (perf != 5 && perf != 10 && perf != 20) perf = 10;
            var cur = new byte[w * h];
            stdin.ReadExactly(cur, 0, cur.Length);
            try
            {
                if (w != sw || h != sh || perf != sperf || fw == null)
                {
                    fw?.Dispose(); bw?.Dispose(); fw = bw = null;
                    // Сетка 2: вектор на каждые 2×2 пикселя — данных вчетверо меньше, качество то же (растягивает Lumo)
                    fw = new Session(ctx, w, h, 2, perf);
                    bw = new Session(ctx, w, h, 2, perf);
                    sw = w; sh = h; sperf = perf; prev = null; fresh = true;
                }
                if (prev == null || reset || prev.Length != cur.Length)
                {
                    prev = cur;
                    Send(id, 3, null, null, 0, 0, 0);
                    continue;
                }
                timer.Restart();
                fw.Upload(prev, cur); bw.Upload(cur, prev);
                fw.Run(fresh); bw.Run(fresh);
                Cu.cuCtxSynchronize();
                var f1 = fw.Download(); var f2 = bw.Download();
                float ms = (float)timer.Elapsed.TotalMilliseconds;
                prev = cur;
                Send(id, 0, f1, f2, fw.OW, fw.OH, ms);
            }
            catch (Exception e)
            {
                Text(id, 2, e.Message);
                fw?.Dispose(); bw?.Dispose(); fw = bw = null; prev = null;
            }
        }
        fw?.Dispose(); bw?.Dispose();
        return 0;
    }
}
