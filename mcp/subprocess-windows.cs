using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// A suspended target joins a non-breakaway Job before any target code runs.
// Only the supervisor owns the Job handle: terminating it closes the handle
// and the kernel terminates every ordinary descendant, including an orphan.
public static class RawSubprocessSupervisor
{
    public sealed class Result
    {
        public int ExitCode = 1;
        public bool Started;
        public bool CleanupConfirmed;
        public int Win32Error;
    }
    sealed class Control { public volatile bool Stop; }
    static readonly IntPtr InvalidHandle = new IntPtr(-1);
    const uint Infinite = 0xffffffff;

    [StructLayout(LayoutKind.Sequential)] struct SecurityAttributes
    { public int Length; public IntPtr Descriptor; [MarshalAs(UnmanagedType.Bool)] public bool Inherit; }
    [StructLayout(LayoutKind.Sequential)] struct StartupInfo
    {
        public int Size; public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
        public short ShowWindow, ReservedSize; public IntPtr ReservedBytes, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)] struct StartupInfoEx
    { public StartupInfo Startup; public IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInformation
    { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }
    [StructLayout(LayoutKind.Sequential)] struct BasicLimits
    {
        public long PerProcessUserTime, PerJobUserTime; public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet; public uint ActiveProcessLimit;
        public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] struct IoCounters
    { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits
    { public BasicLimits Basic; public IoCounters Io; public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory; }
    [StructLayout(LayoutKind.Sequential)] struct Accounting
    {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting accounting, uint length, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes,
        bool inheritHandles, uint flags, IntPtr environment, string directory, ref StartupInfoEx startup, out ProcessInformation info);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source,
        IntPtr targetProcess, out IntPtr target, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern IntPtr CreateFileW(string name, uint access, uint share, ref SecurityAttributes attributes, uint creation, uint flags, IntPtr template);

    static void Require(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
    static void Close(ref IntPtr handle) { if (handle != IntPtr.Zero && handle != InvalidHandle) CloseHandle(handle); handle = IntPtr.Zero; }
    static IntPtr InheritedStandardHandle(int kind)
    {
        IntPtr duplicate;
        Require(DuplicateHandle(GetCurrentProcess(), GetStdHandle(kind), GetCurrentProcess(), out duplicate, 0, true, 2));
        return duplicate;
    }
    // Windows CRT quoting, with an explicit application path and no shell.
    public static string QuoteArgument(string value)
    {
        if (value == null || value.IndexOf('\0') >= 0) throw new ArgumentException("invalid argument");
        StringBuilder quoted = new StringBuilder("\""); int slashes = 0;
        foreach (char character in value)
        {
            if (character == '\\') { slashes++; continue; }
            if (character == '"') quoted.Append('\\', slashes * 2 + 1).Append('"');
            else quoted.Append('\\', slashes).Append(character);
            slashes = 0;
        }
        return quoted.Append('\\', slashes * 2).Append('"').ToString();
    }
    static bool EmptyJob(IntPtr job, int milliseconds)
    {
        System.Diagnostics.Stopwatch elapsed = System.Diagnostics.Stopwatch.StartNew();
        do
        {
            Accounting accounting;
            if (!QueryInformationJobObject(job, 1, out accounting, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)) return false;
            if (accounting.ActiveProcesses == 0) return true;
            Thread.Sleep(10);
        } while (elapsed.ElapsedMilliseconds < milliseconds);
        return false;
    }
    public static Result Run(string file, string[] arguments)
    {
        Result result = new Result(); Control control = new Control();
        Thread reader = new Thread(delegate() {
            try { Console.In.ReadLine(); } catch { }
            control.Stop = true; // explicit cancel, EOF or a broken parent pipe
        });
        reader.IsBackground = true; reader.Start();
        IntPtr job = IntPtr.Zero, input = IntPtr.Zero, output = IntPtr.Zero, error = IntPtr.Zero;
        IntPtr attributes = IntPtr.Zero, handles = IntPtr.Zero; bool initialized = false, assigned = false;
        ProcessInformation process = new ProcessInformation();
        try
        {
            if (control.Stop) { result.CleanupConfirmed = true; return result; }
            job = CreateJobObjectW(IntPtr.Zero, null); Require(job != IntPtr.Zero);
            ExtendedLimits limits = new ExtendedLimits(); limits.Basic.Flags = 0x2000; // KILL_ON_JOB_CLOSE, no breakaway
            Require(SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits))));
            SecurityAttributes security = new SecurityAttributes(); security.Length = Marshal.SizeOf(typeof(SecurityAttributes)); security.Inherit = true;
            input = CreateFileW("NUL", 0x80000000, 3, ref security, 3, 0x80, IntPtr.Zero); Require(input != InvalidHandle);
            output = InheritedStandardHandle(-11); error = InheritedStandardHandle(-12);
            IntPtr bytes = IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
            attributes = Marshal.AllocHGlobal(bytes); Require(InitializeProcThreadAttributeList(attributes, 1, 0, ref bytes)); initialized = true;
            handles = Marshal.AllocHGlobal(IntPtr.Size * 3);
            Marshal.WriteIntPtr(handles, 0, input); Marshal.WriteIntPtr(handles, IntPtr.Size, output); Marshal.WriteIntPtr(handles, IntPtr.Size * 2, error);
            Require(UpdateProcThreadAttribute(attributes, 0, new IntPtr(0x20002), handles, new IntPtr(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero));
            StartupInfoEx startup = new StartupInfoEx(); startup.Startup.Size = Marshal.SizeOf(typeof(StartupInfoEx));
            startup.Startup.Flags = 0x100; startup.Startup.Input = input; startup.Startup.Output = output; startup.Startup.Error = error; startup.Attributes = attributes;
            StringBuilder command = new StringBuilder(QuoteArgument(file));
            foreach (string argument in arguments) command.Append(' ').Append(QuoteArgument(argument));
            if (command.Length >= 32767) throw new ArgumentException("command too long");
            if (control.Stop) { result.CleanupConfirmed = true; return result; }
            Require(CreateProcessW(file, command, IntPtr.Zero, IntPtr.Zero, true, 0x08080004, IntPtr.Zero, null, ref startup, out process));
            result.Started = true;
            Require(AssignProcessToJobObject(job, process.Process)); assigned = true;
            if (!control.Stop) Require(ResumeThread(process.Thread) != Infinite);
            Close(ref process.Thread);
            while (!control.Stop)
            {
                uint wait = WaitForSingleObject(process.Process, 25);
                if (wait == 0) { uint code; Require(GetExitCodeProcess(process.Process, out code)); result.ExitCode = unchecked((int)code); break; }
                if (wait == Infinite) throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            Require(TerminateJobObject(job, 1));
            result.CleanupConfirmed = EmptyJob(job, 1500);
        }
        catch (Win32Exception failure) { result.Win32Error = failure.NativeErrorCode; }
        catch { result.Win32Error = -1; }
        finally
        {
            if (result.Started && !result.CleanupConfirmed)
            {
                if (assigned) { TerminateJobObject(job, 1); result.CleanupConfirmed = EmptyJob(job, 500); }
                else { TerminateProcess(process.Process, 1); result.CleanupConfirmed = WaitForSingleObject(process.Process, 500) == 0; }
            }
            else if (!result.Started) result.CleanupConfirmed = true;
            Close(ref process.Thread); Close(ref process.Process); Close(ref job);
            Close(ref input); Close(ref output); Close(ref error);
            if (initialized) DeleteProcThreadAttributeList(attributes);
            if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
            if (handles != IntPtr.Zero) Marshal.FreeHGlobal(handles);
        }
        return result;
    }
}
