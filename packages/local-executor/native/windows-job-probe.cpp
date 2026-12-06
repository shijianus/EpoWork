#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cwchar>
#include <string>

// Test-only executable. It never resumes a successfully created breakaway
// target, even when containment is incorrectly configured by its caller.
namespace {
constexpr DWORD kFailure = 125;
struct Handle {
  HANDLE value = nullptr;
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
};
void Error(const char* operation, DWORD error) {
  std::printf("{\"event\":\"error\",\"operation\":\"%s\",\"win32Error\":%lu}\n", operation, error);
}
bool Unsigned(const wchar_t* text, DWORD* result) {
  if (!*text) return false;
  uint64_t value = 0;
  for (; *text; ++text) {
    if (*text < L'0' || *text > L'9') return false;
    value = value * 10 + static_cast<unsigned>(*text - L'0');
    if (value > MAXDWORD) return false;
  }
  *result = static_cast<DWORD>(value);
  return true;
}
std::wstring Quote(const std::wstring& value) {
  std::wstring result = L"\"";
  size_t slashes = 0;
  for (wchar_t c : value) {
    if (c == L'\\') ++slashes;
    else {
      result.append(slashes * (c == L'"' ? 2 : 1), L'\\');
      slashes = 0;
      if (c == L'"') result += L'\\';
      result += c;
    }
  }
  result.append(slashes * 2, L'\\');
  return result + L'"';
}
bool IsAbsolute(const std::wstring& file) {
  return (file.size() >= 3 &&
          ((file[0] >= L'A' && file[0] <= L'Z') || (file[0] >= L'a' && file[0] <= L'z')) &&
          file[1] == L':' && (file[2] == L'\\' || file[2] == L'/')) ||
         (file.size() > 2 && file[0] == L'\\' && file[1] == L'\\');
}
struct BasicProcessInformation {
  ULONG_PTR reserved1;
  PVOID peb;
  ULONG_PTR reserved2[2];
  ULONG_PTR pid;
  ULONG_PTR parentPid;
};
bool Parent(HANDLE process, DWORD* parent) {
  using Query = LONG(NTAPI*)(HANDLE, ULONG, PVOID, ULONG, PULONG);
  const HMODULE module = GetModuleHandleW(L"ntdll.dll");
  const FARPROC address = module ? GetProcAddress(module, "NtQueryInformationProcess") : nullptr;
  if (!address) { Error("GetProcAddress(NtQueryInformationProcess)", GetLastError()); return false; }
  Query query = nullptr;
  static_assert(sizeof(query) == sizeof(address), "function pointer size");
  std::memcpy(&query, &address, sizeof(query));
  BasicProcessInformation info{};
  if (query(process, 0, &info, sizeof(info), nullptr) < 0 || info.parentPid > MAXDWORD) {
    Error("NtQueryInformationProcess", ERROR_GEN_FAILURE);
    return false;
  }
  *parent = static_cast<DWORD>(info.parentPid);
  return true;
}
DWORD Process(int argc, wchar_t** argv) {
  DWORD pid = 0;
  DWORD milliseconds = 0;
  const bool watch = argc == 5 && wcscmp(argv[3], L"--watch") == 0;
  if ((argc != 3 && argc != 5) || !Unsigned(argv[2], &pid) || !pid ||
      (argc == 5 && ((!watch && wcscmp(argv[3], L"--wait") != 0) ||
                     !Unsigned(argv[4], &milliseconds) || milliseconds > 30000 ||
                     (watch && !milliseconds)))) {
    Error("Arguments", ERROR_INVALID_PARAMETER);
    return kFailure;
  }
  Handle process{OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid)};
  if (!process.value) {
    const DWORD error = GetLastError();
    if (error == ERROR_INVALID_PARAMETER && !watch) {
      std::printf("{\"event\":\"process\",\"pid\":%lu,\"exists\":false,\"win32Error\":%lu}\n", pid, error);
      return 0;
    }
    Error("OpenProcess", error);
    return kFailure;
  }
  DWORD parent = 0;
  if (!Parent(process.value, &parent)) return kFailure;
  BOOL inJob = FALSE;
  if (!IsProcessInJob(process.value, nullptr, &inJob)) {
    Error("IsProcessInJob", GetLastError());
    return kFailure;
  }
  if (watch) {
    // Hold this exact process HANDLE before the helper dies. PID reuse or a
    // successful Job acknowledgement cannot substitute for observed OS death.
    const DWORD initial = WaitForSingleObject(process.value, 0);
    if (initial != WAIT_TIMEOUT) {
      Error("WatchRequiresLiveProcess", initial == WAIT_FAILED ? GetLastError() : ERROR_PROCESS_ABORTED);
      return kFailure;
    }
    std::printf("{\"event\":\"watching\",\"pid\":%lu,\"ppid\":%lu,\"inJob\":%s,\"alive\":true,\"heldHandle\":true}\n",
                pid, parent, inJob ? "true" : "false");
    if (std::fflush(stdout) != 0) return kFailure;
  }
  const DWORD wait = WaitForSingleObject(process.value, milliseconds);
  if (wait != WAIT_OBJECT_0 && wait != WAIT_TIMEOUT) {
    Error("WaitForSingleObject", GetLastError());
    return kFailure;
  }
  DWORD exitCode = 0;
  if (!GetExitCodeProcess(process.value, &exitCode)) {
    Error("GetExitCodeProcess", GetLastError());
    return kFailure;
  }
  if (watch) {
    std::printf("{\"event\":\"observed-exit\",\"pid\":%lu,\"alive\":%s,\"heldHandle\":true,\"exitCode\":%lu}\n",
                pid, wait == WAIT_TIMEOUT ? "true" : "false", exitCode);
    return wait == WAIT_OBJECT_0 ? 0 : kFailure;
  }
  std::printf("{\"event\":\"process\",\"pid\":%lu,\"exists\":true,\"ppid\":%lu,\"inJob\":%s,\"alive\":%s,\"exitCode\":",
              pid, parent, inJob ? "true" : "false", wait == WAIT_TIMEOUT ? "true" : "false");
  if (wait == WAIT_TIMEOUT) std::printf("null");
  else std::printf("%lu", exitCode);
  std::printf("}\n");
  return 0;
}
struct ReleaseInput {
  HANDLE pipe = nullptr;
  char byte = 0;
  DWORD count = 0;
  DWORD error = ERROR_SUCCESS;
};
DWORD WINAPI ReadRelease(void* argument) {
  auto* input = static_cast<ReleaseInput*>(argument);
  if (!ReadFile(input->pipe, &input->byte, 1, &input->count, nullptr))
    input->error = GetLastError();
  return 0;
}
DWORD Breakaway(int argc, wchar_t** argv) {
  const bool held = wcscmp(argv[1], L"--breakaway-held") == 0;
  if (argc < 4 || wcscmp(argv[2], L"--") != 0 || !IsAbsolute(argv[3]) ||
      std::wstring(argv[3]).find(L'"') != std::wstring::npos) {
    Error("Arguments", ERROR_INVALID_PARAMETER);
    return kFailure;
  }
  BOOL inJob = FALSE;
  if (!IsProcessInJob(GetCurrentProcess(), nullptr, &inJob)) {
    Error("IsProcessInJob", GetLastError());
    return kFailure;
  }
  // A Node spawn can insert its own silent-breakaway Job beneath the helper's
  // Job. Report the caller's immediate Job rather than treating inJob:true as
  // proof that CREATE_BREAKAWAY_FROM_JOB must fail at this particular layer.
  if (inJob) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
    if (!QueryInformationJobObject(nullptr, JobObjectExtendedLimitInformation,
                                   &limits, sizeof(limits), nullptr) ||
        !QueryInformationJobObject(nullptr, JobObjectBasicAccountingInformation,
                                   &accounting, sizeof(accounting), nullptr)) {
      Error("QueryImmediateJob", GetLastError());
      return kFailure;
    }
    std::fprintf(stderr,
                 "{\"event\":\"immediate-job\",\"pid\":%lu,\"limitFlags\":%lu,"
                 "\"activeProcesses\":%lu,\"totalProcesses\":%lu,"
                 "\"breakawayOk\":%s,\"silentBreakawayOk\":%s}\n",
                 GetCurrentProcessId(), limits.BasicLimitInformation.LimitFlags,
                 accounting.ActiveProcesses, accounting.TotalProcesses,
                 limits.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_BREAKAWAY_OK ? "true" : "false",
                 limits.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK ? "true" : "false");
    if (std::fflush(stderr) != 0) return kFailure;
  }
  std::wstring commandLine = Quote(argv[3]);
  for (int i = 4; i < argc; ++i) commandLine += L' ' + Quote(argv[i]);
  STARTUPINFOW startup{};
  startup.cb = sizeof(startup);
  PROCESS_INFORMATION process{};
  if (!CreateProcessW(argv[3], commandLine.data(), nullptr, nullptr, FALSE,
                      CREATE_SUSPENDED | CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW,
                      nullptr, nullptr, &startup, &process)) {
    const DWORD error = GetLastError();
    const bool denied = error == ERROR_ACCESS_DENIED;
    std::printf("{\"event\":\"breakaway\",\"inJob\":%s,\"denied\":%s,\"win32Error\":%lu,\"targetResumed\":false}\n",
                inJob ? "true" : "false", denied ? "true" : "false", error);
    return denied && inJob ? 0 : kFailure;
  }
  Handle target{process.hProcess};
  Handle thread{process.hThread};
  bool released = !held;
  if (held) {
    // Retain this exact suspended process HANDLE while the owning helper
    // independently queries its Job PID list. Target code is never resumed.
    std::printf("{\"event\":\"breakaway-created\",\"pid\":%lu,\"inJob\":%s,\"targetResumed\":false,\"heldHandle\":true}\n",
                process.dwProcessId, inJob ? "true" : "false");
    const bool flushed = std::fflush(stdout) == 0;
    ReleaseInput input{GetStdHandle(STD_INPUT_HANDLE)};
    Handle reader{flushed ? CreateThread(nullptr, 0, ReadRelease, &input, 0, nullptr) : nullptr};
    if (!reader.value) Error("StartBreakawayReleaseReader", flushed ? GetLastError() : ERROR_WRITE_FAULT);
    else {
      const DWORD readWait = WaitForSingleObject(reader.value, 10000);
      if (readWait == WAIT_OBJECT_0)
        released = input.error == ERROR_SUCCESS && input.count == 1 && input.byte == 'x';
      else {
        const DWORD error = readWait == WAIT_TIMEOUT ? ERROR_TIMEOUT : GetLastError();
        CancelSynchronousIo(reader.value);
        if (WaitForSingleObject(reader.value, 1000) != WAIT_OBJECT_0) {
          TerminateProcess(target.value, kFailure);
          WaitForSingleObject(target.value, 10000);
          Error("JoinBreakawayReleaseReader", error);
          std::fflush(stdout);
          ExitProcess(kFailure);
        }
        Error("WaitForBreakawayRelease", error);
      }
      if (!released && readWait == WAIT_OBJECT_0)
        Error("ReadBreakawayRelease", input.error ? input.error : ERROR_INVALID_DATA);
    }
  }
  const BOOL terminated = TerminateProcess(target.value, kFailure);
  const DWORD terminationError = terminated ? 0 : GetLastError();
  const DWORD waited = WaitForSingleObject(target.value, 10000);
  if (!terminated) Error("TerminateProcess", terminationError);
  if (waited != WAIT_OBJECT_0) Error("WaitForSingleObject", waited == WAIT_TIMEOUT ? ERROR_TIMEOUT : GetLastError());
  std::printf("{\"event\":\"breakaway\",\"inJob\":%s,\"denied\":false,\"win32Error\":0,\"pid\":%lu,\"targetResumed\":false,\"terminated\":%s}\n",
              inJob ? "true" : "false", process.dwProcessId,
              terminated && waited == WAIT_OBJECT_0 ? "true" : "false");
  return terminated && waited == WAIT_OBJECT_0 && released ? 1 : kFailure;
}
DWORD LaunchInJob(int argc, wchar_t** argv) {
  if (argc < 4 || wcscmp(argv[2], L"--") != 0 || !IsAbsolute(argv[3]) ||
      std::wstring(argv[3]).find(L'"') != std::wstring::npos) {
    Error("Arguments", ERROR_INVALID_PARAMETER);
    return kFailure;
  }
  std::wstring commandLine = Quote(argv[3]);
  for (int i = 4; i < argc; ++i) commandLine += L' ' + Quote(argv[i]);
  if (commandLine.size() >= 32767) {
    Error("Arguments", ERROR_BAD_LENGTH);
    return kFailure;
  }
  Handle job{CreateJobObjectW(nullptr, nullptr)};
  if (!job.value) {
    Error("CreateJobObjectW", GetLastError());
    return kFailure;
  }
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits,
                               sizeof(limits))) {
    Error("SetInformationJobObject", GetLastError());
    return kFailure;
  }
  SIZE_T attributeBytes = 0;
  InitializeProcThreadAttributeList(nullptr, 1, 0, &attributeBytes);
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || !attributeBytes) {
    Error("InitializeProcThreadAttributeList", GetLastError());
    return kFailure;
  }
  void* attributeStorage = HeapAlloc(GetProcessHeap(), 0, attributeBytes);
  if (!attributeStorage) {
    Error("HeapAlloc", ERROR_NOT_ENOUGH_MEMORY);
    return kFailure;
  }
  auto* attributes = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attributeStorage);
  if (!InitializeProcThreadAttributeList(attributes, 1, 0, &attributeBytes)) {
    const DWORD error = GetLastError();
    HeapFree(GetProcessHeap(), 0, attributeStorage);
    Error("InitializeProcThreadAttributeList", error);
    return kFailure;
  }
  const auto destroyAttributes = [&]() {
    DeleteProcThreadAttributeList(attributes);
    HeapFree(GetProcessHeap(), 0, attributeStorage);
  };
  HANDLE jobs[] = {job.value};
  if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs,
                                 sizeof(jobs), nullptr, nullptr)) {
    const DWORD error = GetLastError();
    destroyAttributes();
    Error("UpdateProcThreadAttribute(JOB_LIST)", error);
    return kFailure;
  }
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.lpAttributeList = attributes;
  PROCESS_INFORMATION process{};
  const BOOL created = CreateProcessW(argv[3], commandLine.data(), nullptr, nullptr, FALSE,
                                      EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED |
                                          CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
                                      nullptr, nullptr, &startup.StartupInfo, &process);
  const DWORD createError = created ? ERROR_SUCCESS : GetLastError();
  destroyAttributes();
  if (!created) {
    Error("CreateProcessW", createError);
    return kFailure;
  }
  Handle target{process.hProcess};
  Handle thread{process.hThread};
  BOOL assigned = FALSE;
  const BOOL membershipQueried = IsProcessInJob(target.value, job.value, &assigned);
  if (!membershipQueried || !assigned) {
    const DWORD error = membershipQueried ? ERROR_INVALID_DATA : GetLastError();
    TerminateProcess(target.value, kFailure);
    WaitForSingleObject(target.value, 10000);
    Error("VerifyExternalJobMembership", error);
    return kFailure;
  }
  const DWORD suspended = ResumeThread(thread.value);
  if (suspended == MAXDWORD || suspended != 1) {
    const DWORD error = suspended == MAXDWORD ? GetLastError() : ERROR_INVALID_STATE;
    TerminateJobObject(job.value, kFailure);
    WaitForSingleObject(target.value, 10000);
    Error("ResumeThread", error);
    return kFailure;
  }
  CloseHandle(thread.value);
  thread.value = nullptr;
  const DWORD wait = WaitForSingleObject(target.value, 30000);
  DWORD exitCode = kFailure;
  bool completed = wait == WAIT_OBJECT_0 && GetExitCodeProcess(target.value, &exitCode);
  if (!completed) {
    const DWORD error = wait == WAIT_TIMEOUT ? ERROR_TIMEOUT : GetLastError();
    TerminateJobObject(job.value, kFailure);
    WaitForSingleObject(target.value, 10000);
    Error("WaitForExternalJobOwner", error);
    exitCode = kFailure;
  }
  if (!TerminateJobObject(job.value, kFailure)) {
    Error("TerminateExternalJob", GetLastError());
    return kFailure;
  }
  DWORD emptyObservations = 0;
  const ULONGLONG deadline = GetTickCount64() + 10000;
  do {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION before{}, after{};
    struct { DWORD assigned; DWORD count; ULONG_PTR pids[64]; } members{};
    if (!QueryInformationJobObject(job.value, JobObjectBasicAccountingInformation,
                                   &before, sizeof(before), nullptr) ||
        !QueryInformationJobObject(job.value, JobObjectBasicProcessIdList,
                                   &members, sizeof(members), nullptr) ||
        !QueryInformationJobObject(job.value, JobObjectBasicAccountingInformation,
                                   &after, sizeof(after), nullptr)) {
      Error("QueryExternalJobAccounting", GetLastError());
      return kFailure;
    }
    if (before.ActiveProcesses == 0 && after.ActiveProcesses == 0 &&
        before.TotalProcesses == after.TotalProcesses &&
        before.TotalTerminatedProcesses == after.TotalTerminatedProcesses &&
        members.assigned == 0 && members.count == 0) {
      if (++emptyObservations == 3) break;
    } else emptyObservations = 0;
    Sleep(10);
  } while (GetTickCount64() < deadline);
  if (emptyObservations != 3) {
    Error("WaitForExternalJobEmptyStable", ERROR_TIMEOUT);
    return kFailure;
  }
  std::printf("{\"event\":\"external-job-owner\",\"pid\":%lu,\"exitCode\":%lu,\"activeProcesses\":0,\"pids\":[],\"emptyObservations\":3}\n",
              process.dwProcessId, exitCode);
  return completed ? exitCode : kFailure;
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
  DWORD exitCode = kFailure;
  if (argc >= 2 && wcscmp(argv[1], L"--process") == 0) exitCode = Process(argc, argv);
  else if (argc >= 2 && (wcscmp(argv[1], L"--breakaway") == 0 ||
                        wcscmp(argv[1], L"--breakaway-held") == 0)) exitCode = Breakaway(argc, argv);
  else if (argc >= 2 && wcscmp(argv[1], L"--launch-in-job") == 0)
    exitCode = LaunchInJob(argc, argv);
  else Error("Arguments", ERROR_INVALID_PARAMETER);
  if (std::fflush(stdout) != 0) exitCode = kFailure;
  ExitProcess(exitCode);
}
