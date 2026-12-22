// LumoPad — виртуальный геймпад для Lumo.
// Строки на входе:
//   start ds4|x360
//   s lx ly rx ry l2 r2 mask     стики −1000..1000 (вверх — плюс), курки 0..255, кнопки — биты (см. ниже)
//   stop
// Строки на выходе: ready <тип> | error driver|other <текст>
// Биты: 0 крест, 1 круг, 2 квадрат, 3 треугольник, 4 L1, 5 R1, 6 L3, 7 R3, 8 Share, 9 Options, 10 PS, 11 тачпад,
//       12 вверх, 13 вниз, 14 влево, 15 вправо
using System;
using System.Globalization;
using System.Threading;
using Nefarius.ViGEm.Client;
using Nefarius.ViGEm.Client.Exceptions;
using Nefarius.ViGEm.Client.Targets;
using Nefarius.ViGEm.Client.Targets.DualShock4;
using Nefarius.ViGEm.Client.Targets.Xbox360;

namespace LumoPad;

static class Program
{
    static readonly object gate = new();
    static ViGEmClient client;
    static IDualShock4Controller ds;
    static IXbox360Controller xb;
    static long lastPacket;
    static bool neutral = true;

    static void Say(string s) { Console.Out.WriteLine(s); Console.Out.Flush(); }

    static void Unplug()
    {
        try { ds?.Disconnect(); } catch { }
        try { xb?.Disconnect(); } catch { }
        ds = null; xb = null;
    }

    static void Plug(string kind)
    {
        Unplug();
        client ??= new ViGEmClient();
        if (kind == "x360") { xb = client.CreateXbox360Controller(); xb.AutoSubmitReport = false; xb.Connect(); }
        else { kind = "ds4"; ds = client.CreateDualShock4Controller(); ds.AutoSubmitReport = false; ds.Connect(); }
        Apply(new int[7]);
        Say("ready " + kind);
    }

    static byte B(int v, bool invert)
    {
        double x = Math.Clamp(v, -1000, 1000) / 1000.0 * (invert ? -1 : 1);
        return (byte)Math.Clamp((int)Math.Round(128 + x * (x < 0 ? 128 : 127)), 0, 255);
    }
    static short Sh(int v) => (short)(Math.Clamp(v, -1000, 1000) * 32767 / 1000);

    static void Apply(int[] a)
    {
        int m = a[6];
        bool On(int bit) => (m >> bit & 1) != 0;
        byte l2 = (byte)Math.Clamp(a[4], 0, 255), r2 = (byte)Math.Clamp(a[5], 0, 255);
        if (ds != null)
        {
            // У DualShock 4 ось Y растёт вниз
            ds.SetAxisValue(DualShock4Axis.LeftThumbX, B(a[0], false)); ds.SetAxisValue(DualShock4Axis.LeftThumbY, B(a[1], true));
            ds.SetAxisValue(DualShock4Axis.RightThumbX, B(a[2], false)); ds.SetAxisValue(DualShock4Axis.RightThumbY, B(a[3], true));
            ds.SetSliderValue(DualShock4Slider.LeftTrigger, l2); ds.SetSliderValue(DualShock4Slider.RightTrigger, r2);
            ds.SetButtonState(DualShock4Button.TriggerLeft, l2 > 0); ds.SetButtonState(DualShock4Button.TriggerRight, r2 > 0);
            ds.SetButtonState(DualShock4Button.Cross, On(0)); ds.SetButtonState(DualShock4Button.Circle, On(1));
            ds.SetButtonState(DualShock4Button.Square, On(2)); ds.SetButtonState(DualShock4Button.Triangle, On(3));
            ds.SetButtonState(DualShock4Button.ShoulderLeft, On(4)); ds.SetButtonState(DualShock4Button.ShoulderRight, On(5));
            ds.SetButtonState(DualShock4Button.ThumbLeft, On(6)); ds.SetButtonState(DualShock4Button.ThumbRight, On(7));
            ds.SetButtonState(DualShock4Button.Share, On(8)); ds.SetButtonState(DualShock4Button.Options, On(9));
            ds.SetButtonState(DualShock4SpecialButton.Ps, On(10)); ds.SetButtonState(DualShock4SpecialButton.Touchpad, On(11));
            int y = (On(12) ? 1 : 0) - (On(13) ? 1 : 0), x = (On(15) ? 1 : 0) - (On(14) ? 1 : 0);
            ds.SetDPadDirection((x, y) switch
            {
                (0, 1) => DualShock4DPadDirection.North, (1, 1) => DualShock4DPadDirection.Northeast,
                (1, 0) => DualShock4DPadDirection.East, (1, -1) => DualShock4DPadDirection.Southeast,
                (0, -1) => DualShock4DPadDirection.South, (-1, -1) => DualShock4DPadDirection.Southwest,
                (-1, 0) => DualShock4DPadDirection.West, (-1, 1) => DualShock4DPadDirection.Northwest,
                _ => DualShock4DPadDirection.None,
            });
            ds.SubmitReport();
        }
        if (xb != null)
        {
            xb.SetAxisValue(Xbox360Axis.LeftThumbX, Sh(a[0])); xb.SetAxisValue(Xbox360Axis.LeftThumbY, Sh(a[1]));
            xb.SetAxisValue(Xbox360Axis.RightThumbX, Sh(a[2])); xb.SetAxisValue(Xbox360Axis.RightThumbY, Sh(a[3]));
            xb.SetSliderValue(Xbox360Slider.LeftTrigger, l2); xb.SetSliderValue(Xbox360Slider.RightTrigger, r2);
            xb.SetButtonState(Xbox360Button.A, On(0)); xb.SetButtonState(Xbox360Button.B, On(1));
            xb.SetButtonState(Xbox360Button.X, On(2)); xb.SetButtonState(Xbox360Button.Y, On(3));
            xb.SetButtonState(Xbox360Button.LeftShoulder, On(4)); xb.SetButtonState(Xbox360Button.RightShoulder, On(5));
            xb.SetButtonState(Xbox360Button.LeftThumb, On(6)); xb.SetButtonState(Xbox360Button.RightThumb, On(7));
            xb.SetButtonState(Xbox360Button.Back, On(8)); xb.SetButtonState(Xbox360Button.Start, On(9));
            xb.SetButtonState(Xbox360Button.Guide, On(10));
            xb.SetButtonState(Xbox360Button.Up, On(12)); xb.SetButtonState(Xbox360Button.Down, On(13));
            xb.SetButtonState(Xbox360Button.Left, On(14)); xb.SetButtonState(Xbox360Button.Right, On(15));
            xb.SubmitReport();
        }
    }

    static int Main()
    {
        // Без этого Windows отдаёт русский текст в старой кодировке
        Console.SetOut(new System.IO.StreamWriter(Console.OpenStandardOutput(), new System.Text.UTF8Encoding(false)) { AutoFlush = true });
        // Страховка от «залипших» кнопок: Lumo молчит дольше 0,4 с — отпускаем всё
        using var guard = new Timer(_ =>
        {
            lock (gate)
            {
                if (neutral || Environment.TickCount64 - lastPacket < 400) return;
                neutral = true;
                try { Apply(new int[7]); } catch { }
            }
        }, null, 100, 100);

        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            var p = line.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (p.Length == 0) continue;
            lock (gate)
            {
                try
                {
                    if (p[0] == "start") Plug(p.Length > 1 ? p[1] : "ds4");
                    else if (p[0] == "stop") { Unplug(); Say("stopped"); }
                    else if (p[0] == "s" && p.Length >= 8)
                    {
                        var a = new int[7];
                        for (int i = 0; i < 7; i++) a[i] = int.Parse(p[i + 1], CultureInfo.InvariantCulture);
                        Apply(a);
                        lastPacket = Environment.TickCount64; neutral = false;
                    }
                }
                catch (VigemBusNotFoundException) { Say("error driver драйвер ViGEmBus не установлен"); }
                catch (Exception e) { Say("error other " + e.GetType().Name + ": " + e.Message.Replace('\n', ' ').Replace('\r', ' ')); }
            }
        }
        lock (gate) { Unplug(); client?.Dispose(); }
        return 0;
    }
}
