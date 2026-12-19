/** @description 포커스 전환 없이 관찰 영역의 지연 변화를 확인하는 테스트 창 */
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

internal sealed class WatchFixture : Form
{
    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr context);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);

    [STAThread]
    private static int Main(string[] args)
    {
        if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) return 1;
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new WatchFixture(args.Length == 1 && args[0] == "--capture-test"));
        return 0;
    }

    protected override bool ShowWithoutActivation { get { return true; } }

    protected override CreateParams CreateParams
    {
        get
        {
            const int WS_EX_NOACTIVATE = 0x08000000;
            CreateParams parameters = base.CreateParams;
            parameters.ExStyle |= WS_EX_NOACTIVATE;
            return parameters;
        }
    }

    private WatchFixture(bool scripted)
    {
        using (Process process = Process.GetCurrentProcess())
        {
            Text = "IO Watch Lab " + process.Id;
        }
        AccessibleName = Text;
        AccessibleRole = AccessibleRole.Window;
        AutoScaleMode = AutoScaleMode.None;
        FormBorderStyle = FormBorderStyle.None;
        ClientSize = scripted ? new Size(1200, 700) : new Size(480, 220);
        StartPosition = FormStartPosition.CenterScreen;

        Button run = new Button {
            Name = "Run", Text = "Run", AccessibleName = "Run",
            AccessibleRole = AccessibleRole.PushButton,
            Location = new Point(24, 90), Size = new Size(104, 40), TabStop = false
        };
        Label status = new Label {
            Name = "Status", Text = "READY", AccessibleRole = AccessibleRole.StaticText,
            Location = new Point(180, 40), Size = new Size(260, 140),
            TextAlign = ContentAlignment.MiddleCenter, ForeColor = Color.White,
            BackColor = Color.SteelBlue, AutoSize = false
        };
        Controls.Add(run);
        Controls.Add(status);

        int count = 0;
        System.Windows.Forms.Timer change = new System.Windows.Forms.Timer { Interval = 400 };
        run.Click += delegate { change.Start(); };
        change.Tick += delegate {
            change.Stop();
            count++;
            status.BackColor = count % 2 == 1 ? Color.ForestGreen : Color.SteelBlue;
            status.Text = "DONE " + count;
        };
        System.Windows.Forms.Timer lifetime = new System.Windows.Forms.Timer { Interval = 120000 };
        lifetime.Tick += delegate { Close(); };
        Shown += delegate {
            const uint SWP_NOSIZE = 1, SWP_NOMOVE = 2, SWP_NOACTIVATE = 16;
            IntPtr bottom = new IntPtr(1);
            if (!SetWindowPos(Handle, bottom, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE))
            {
                Close();
                return;
            }
            lifetime.Start();
            if (scripted)
            {
                Update();
                Console.WriteLine(Handle.ToInt64());
                Thread commands = new Thread(delegate()
                {
                    string command;
                    while ((command = Console.ReadLine()) != null)
                    {
                        string next = command;
                        Invoke(new Action(delegate
                        {
                            if (next.StartsWith("png ", StringComparison.Ordinal))
                            {
                                using (var stream = new MemoryStream(Convert.FromBase64String(next.Substring(4))))
                                using (var bitmap = new Bitmap(stream))
                                {
                                    Console.WriteLine((bitmap.GetPixel(20, 20).ToArgb() & 0xffffff).ToString("x6"));
                                }
                                return;
                            }
                            if (next == "resize") ClientSize = new Size(1120, 650);
                            else if (next == "restore") ClientSize = new Size(1200, 700);
                            else if (next == "outside") BackColor = BackColor == Color.Coral ? Color.Cornsilk : Color.Coral;
                            else status.BackColor = Color.FromArgb(Convert.ToInt32(next, 16) | unchecked((int)0xff000000));
                            Update();
                            Console.WriteLine("painted");
                        }));
                    }
                    BeginInvoke(new Action(Close));
                });
                commands.IsBackground = true;
                commands.Start();
            }
        };
        FormClosed += delegate {
            change.Dispose();
            lifetime.Dispose();
        };
    }
}
