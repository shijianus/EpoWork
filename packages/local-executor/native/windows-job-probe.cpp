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
  if ((argc != 3 && argc != 5) || !Unsigned(argv[2], &pid) || !pid ||
      (argc == 5 && (wcscmp(argv[3], L"--wait") != 0 ||
                     !Unsigned(argv[4], &milliseconds) || milliseconds > 30000))) {
    Error("Arguments", ERROR_INVALID_PARAMETER);
    return kFailure;
  }
  Handle process{OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid)};
  if (!process.value) {
    const DWORD error = GetLastError();
    if (error == ERROR_INVALID_PARAMETER) {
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
  std::printf("{\"event\":\"process\",\"pid\":%lu,\"exists\":true,\"ppid\":%lu,\"inJob\":%s,\"alive\":%s,\"exitCode\":",
              pid, parent, inJob ? "true" : "false", wait == WAIT_TIMEOUT ? "true" : "false");
  if (wait == WAIT_TIMEOUT) std::printf("null");
  else std::printf("%lu", exitCode);
  std::printf("}\n");
  return 0;
}
DWORD Breakaway(int argc, wchar_t** argv) {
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
  const BOOL terminated = TerminateProcess(target.value, kFailure);
  const DWORD terminationError = terminated ? 0 : GetLastError();
  const DWORD waited = WaitForSingleObject(target.value, 10000);
  if (!terminated) Error("TerminateProcess", terminationError);
  if (waited != WAIT_OBJECT_0) Error("WaitForSingleObject", waited == WAIT_TIMEOUT ? ERROR_TIMEOUT : GetLastError());
  std::printf("{\"event\":\"breakaway\",\"inJob\":%s,\"denied\":false,\"win32Error\":0,\"pid\":%lu,\"targetResumed\":false,\"terminated\":%s}\n",
              inJob ? "true" : "false", process.dwProcessId,
              terminated && waited == WAIT_OBJECT_0 ? "true" : "false");
  return 1;
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
  DWORD exitCode = kFailure;
  if (argc >= 2 && wcscmp(argv[1], L"--process") == 0) exitCode = Process(argc, argv);
  else if (argc >= 2 && wcscmp(argv[1], L"--breakaway") == 0) exitCode = Breakaway(argc, argv);
  else Error("Arguments", ERROR_INVALID_PARAMETER);
  if (std::fflush(stdout) != 0) exitCode = kFailure;
  ExitProcess(exitCode);
}
