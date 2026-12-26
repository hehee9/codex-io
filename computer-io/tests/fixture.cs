/** @description 입력, 지연 응답과 부분 화면 변화를 확인하는 일회용 Windows 테스트 창 */
using System;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

internal static class FixtureProgram
{
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hwnd);

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 4 && args[0] == "--check-window")
        {
            if (GetForegroundWindow() != new IntPtr(long.Parse(args[1]))) return 1;
            if (IsIconic(new IntPtr(long.Parse(args[2]))) != bool.Parse(args[3])) return 2;
            return 0;
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new FixtureForm());
        return 0;
    }
}

internal sealed class FixtureForm : Form
{
    private readonly Timer _runTimer = new Timer();
    private readonly Timer _paintTimer = new Timer();
    private readonly Timer _lifetimeTimer = new Timer();
    private int _runCount;

    internal FixtureForm()
    {
        using (Process process = Process.GetCurrentProcess())
        {
            Text = "Computer IO Lab " + process.Id.ToString();
        }

        Name = "ComputerIoLab";
        AccessibleName = Text;
        AccessibleRole = AccessibleRole.Window;
        AutoScaleMode = AutoScaleMode.None;
        ClientSize = new Size(700, 460);
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        ShowInTaskbar = true;

        Label inputCaption = new Label();
        inputCaption.Name = "InputCaption";
        inputCaption.AccessibleName = "한국어 입력";
        inputCaption.AccessibleRole = AccessibleRole.StaticText;
        inputCaption.AutoSize = false;
        inputCaption.Location = new Point(24, 32);
        inputCaption.Size = new Size(110, 25);
        inputCaption.TabStop = false;
        inputCaption.Text = "한국어 입력";
        inputCaption.TextAlign = ContentAlignment.MiddleLeft;

        TextBox input = new TextBox();
        input.Name = "Input";
        input.AccessibleName = "Input";
        input.AccessibleRole = AccessibleRole.Text;
        input.Location = new Point(146, 32);
        input.Size = new Size(520, 25);
        input.TabIndex = 0;

        Label passwordCaption = new Label();
        passwordCaption.Name = "PasswordCaption";
        passwordCaption.AccessibleName = "Password label";
        passwordCaption.AccessibleRole = AccessibleRole.StaticText;
        passwordCaption.AutoSize = false;
        passwordCaption.Location = new Point(24, 78);
        passwordCaption.Size = new Size(110, 25);
        passwordCaption.TabStop = false;
        passwordCaption.Text = "Password";
        passwordCaption.TextAlign = ContentAlignment.MiddleLeft;

        TextBox password = new TextBox();
        password.Name = "Password";
        password.AccessibleName = "Password";
        password.AccessibleRole = AccessibleRole.Text;
        password.Location = new Point(146, 78);
        password.Size = new Size(300, 25);
        password.TabIndex = 1;
        password.UseSystemPasswordChar = true;
        password.Text = "Lab-Only-Password-42";

        Button run = new Button();
        run.Name = "Run";
        run.AccessibleName = "Run";
        run.AccessibleRole = AccessibleRole.PushButton;
        run.Location = new Point(24, 132);
        run.Size = new Size(104, 34);
        run.TabIndex = 2;
        run.Text = "Run";
        run.UseMnemonic = false;

        Label status = new Label();
        status.Name = "Status";
        status.AccessibleRole = AccessibleRole.StaticText;
        status.AutoSize = false;
        status.Location = new Point(146, 132);
        status.Size = new Size(240, 34);
        status.TabIndex = 3;
        status.TabStop = false;
        status.Text = "Ready";
        status.TextAlign = ContentAlignment.MiddleLeft;

        Button paint = new Button();
        paint.Name = "Paint";
        paint.AccessibleName = "Paint";
        paint.AccessibleRole = AccessibleRole.PushButton;
        paint.Location = new Point(24, 192);
        paint.Size = new Size(104, 34);
        paint.TabIndex = 4;
        paint.Text = "Paint";
        paint.UseMnemonic = false;

        Panel paintPanel = new Panel();
        paintPanel.Name = "PaintPanel";
        paintPanel.AccessibleName = "Paint panel";
        paintPanel.AccessibleRole = AccessibleRole.Pane;
        paintPanel.BackColor = Color.SteelBlue;
        paintPanel.BorderStyle = BorderStyle.FixedSingle;
        paintPanel.Location = new Point(146, 192);
        paintPanel.Size = new Size(60, 36);
        paintPanel.TabStop = false;

        Panel reference = new Panel();
        reference.Name = "ReferencePanel";
        reference.AccessibleName = "Reference panel";
        reference.AccessibleRole = AccessibleRole.Pane;
        reference.Location = new Point(480, 192);
        reference.Size = new Size(60, 36);
        reference.BackColor = Color.ForestGreen;

        Button minimize = new Button();
        minimize.Name = "MinimizeLab";
        minimize.Text = "Minimize lab";
        minimize.AccessibleName = "Minimize lab";
        minimize.AccessibleRole = AccessibleRole.PushButton;
        minimize.Location = new Point(352, 192);
        minimize.Size = new Size(104, 34);
        minimize.Click += delegate { WindowState = FormWindowState.Minimized; };

        Button resize = new Button();
        resize.Name = "Resize";
        resize.AccessibleName = "Resize";
        resize.AccessibleRole = AccessibleRole.PushButton;
        resize.Location = new Point(230, 192);
        resize.Size = new Size(104, 34);
        resize.TabIndex = 5;
        resize.Text = "Resize";
        resize.UseMnemonic = false;

        Button twinOne = new Button();
        twinOne.Name = "TwinOne";
        twinOne.AccessibleName = "Twin";
        twinOne.AccessibleRole = AccessibleRole.PushButton;
        twinOne.Location = new Point(24, 252);
        twinOne.Size = new Size(104, 34);
        twinOne.TabIndex = 6;
        twinOne.Text = "Twin";
        twinOne.UseMnemonic = false;

        Button twinTwo = new Button();
        twinTwo.Name = "TwinTwo";
        twinTwo.AccessibleName = "Twin";
        twinTwo.AccessibleRole = AccessibleRole.PushButton;
        twinTwo.Location = new Point(146, 252);
        twinTwo.Size = new Size(104, 34);
        twinTwo.TabIndex = 7;
        twinTwo.Text = "Twin";
        twinTwo.UseMnemonic = false;

        CheckBox check = new CheckBox();
        check.Name = "Check";
        check.AccessibleName = "Check";
        check.AccessibleRole = AccessibleRole.CheckButton;
        check.AutoSize = true;
        check.Location = new Point(24, 316);
        check.TabIndex = 8;
        check.Text = "Check";
        check.UseMnemonic = false;
        check.UseVisualStyleBackColor = true;

        AcceptButton = run;

        Controls.Add(inputCaption);
        Controls.Add(input);
        Controls.Add(passwordCaption);
        Controls.Add(password);
        Controls.Add(run);
        Controls.Add(status);
        Controls.Add(paint);
        Controls.Add(paintPanel);
        Controls.Add(reference);
        Controls.Add(minimize);
        Controls.Add(resize);
        Controls.Add(twinOne);
        Controls.Add(twinTwo);
        Controls.Add(check);

        Button source = new Button { Text = "Drag source", Location = new Point(146, 316), Size = run.Size };
        Button target = new Button { Text = "Drop target", Location = new Point(272, 316), Size = run.Size };
        source.Click += delegate { _showDragSurface(true); };
        target.Click += delegate { _showDragSurface(false); };
        Controls.Add(source);
        Controls.Add(target);

        Button keys = new Button { Text = "Record keys", Location = new Point(398, 316), Size = run.Size };
        int keyCount = 0;
        keys.KeyDown += delegate(object sender, KeyEventArgs e)
        {
            if (e.KeyCode == Keys.ControlKey || e.KeyCode == Keys.ShiftKey) return;
            input.AppendText((e.Control ? "Ctrl+" : "") + (e.Shift ? "Shift+" : "") +
                (e.Alt ? "Alt+" : "") + e.KeyValue.ToString("X2") + " ");
            status.Text = "Keys " + (++keyCount).ToString();
        };
        Controls.Add(keys);

        _runTimer.Interval = 750;
        _runTimer.Tick += delegate(object sender, EventArgs e)
        {
            _runTimer.Stop();
            status.Text = "Done " + _runCount.ToString();
        };

        _lifetimeTimer.Interval = 120000;
        _lifetimeTimer.Tick += delegate(object sender, EventArgs e)
        {
            _lifetimeTimer.Stop();
            Close();
        };

        run.Click += delegate(object sender, EventArgs e)
        {
            _runCount++;
            status.Text = "Busy";
            _runTimer.Stop();
            _runTimer.Start();
        };

        paint.Click += delegate { _paintTimer.Start(); };
        _paintTimer.Interval = 500;
        _paintTimer.Tick += delegate(object sender, EventArgs e)
        {
            _paintTimer.Stop();
            paintPanel.BackColor = paintPanel.BackColor == Color.SteelBlue
                ? Color.OrangeRed
                : Color.SteelBlue;
        };

        bool expanded = false;
        resize.Click += delegate(object sender, EventArgs e)
        {
            expanded = !expanded;
            ClientSize = new Size(expanded ? 840 : 700, 460);
        };

        Shown += delegate(object sender, EventArgs e)
        {
            ActiveControl = null;
            _lifetimeTimer.Start();
        };

        FormClosed += delegate(object sender, FormClosedEventArgs e)
        {
            _runTimer.Dispose();
            _paintTimer.Dispose();
            _lifetimeTimer.Dispose();
        };
    }

    /** @description 작업 영역 중앙에 서로 붙어 있는 두 창으로 드래그 경로 한정 */
    private void _showDragSurface(bool source)
    {
        Rectangle area = Screen.FromControl(this).WorkingArea;
        int middle = area.Left + area.Width / 2;
        Bounds = new Rectangle(source ? middle - 260 : middle, area.Top + area.Height / 2 - 100,
            source ? 260 : 320, 200);
        Label surface = new Label {
            Dock = DockStyle.Fill,
            TextAlign = ContentAlignment.MiddleCenter,
            Text = source ? "Ready to drag" : "Waiting for drop"
        };
        if (source)
        {
            surface.MouseDown += delegate(object sender, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left)
                    surface.DoDragDrop(Process.GetCurrentProcess().Id.ToString(), DragDropEffects.Copy);
            };
        }
        else
        {
            surface.AllowDrop = true;
            surface.DragEnter += delegate(object sender, DragEventArgs e)
            {
                if (e.Data.GetDataPresent(DataFormats.UnicodeText)) e.Effect = DragDropEffects.Copy;
            };
            surface.DragDrop += delegate(object sender, DragEventArgs e)
            {
                surface.Text = "Received " + e.Data.GetData(DataFormats.UnicodeText);
            };
        }
        Controls.Add(surface);
        surface.BringToFront();
    }
}
