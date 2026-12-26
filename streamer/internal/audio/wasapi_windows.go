//go:build windows

package audio

import (
	"fmt"
	"sync"
	"syscall"
	"unsafe"

	"darkhelpdesk/streamer/internal/mixer"
	"github.com/go-ole/go-ole"
	"github.com/moutend/go-wca/pkg/wca"
	"golang.org/x/sys/windows"
)

type wasapiCapturer struct {
	mu         sync.Mutex
	enumerator *wca.IMMDeviceEnumerator
	loopback   *wca.IAudioClient
	capture    *wca.IAudioCaptureClient
	loopFormat Format
	outputID   string
	micClient  *wca.IAudioClient
	micCapture *wca.IAudioCaptureClient
	micFormat  Format
	micOpen    bool
	loopFIFO   SampleFIFO
	micFIFO    SampleFIFO
}

type silentCapturer struct{}

func (silentCapturer) Refresh() ([]mixer.Session, []mixer.Mic, error) {
	return nil, []mixer.Mic{{ID: "default", Name: "Default Microphone"}}, nil
}
func (silentCapturer) Outputs() []mixer.Mic { return []mixer.Mic{{ID: "default", Name: "Default Output"}} }
func (silentCapturer) SetOutput(string) error { return nil }
func (silentCapturer) SetApp(int, int, bool) error { return nil }
func (silentCapturer) ReadPCM(bool, string, int) ([]int16, error) {
	return make([]int16, CanonicalRate/50*CanonicalChannels), nil
}
func (silentCapturer) Close() {}

func openPlatform() (Capturer, error) {
	c, err := openWASAPI()
	if err != nil {
		return silentCapturer{}, nil
	}
	return c, nil
}

func openWASAPI() (*wasapiCapturer, error) {
	_ = ole.CoInitializeEx(0, ole.COINIT_MULTITHREADED)
	c := &wasapiCapturer{}
	if err := wca.CoCreateInstance(wca.CLSID_MMDeviceEnumerator, 0, wca.CLSCTX_ALL, wca.IID_IMMDeviceEnumerator, &c.enumerator); err != nil {
		return nil, err
	}
	if err := c.openLoopback(); err != nil {
		c.Close()
		return nil, err
	}
	return c, nil
}

func (c *wasapiCapturer) openLoopback() error {
	return c.openLoopbackOn(c.outputID)
}

func (c *wasapiCapturer) closeLoopback() {
	if c.loopback != nil {
		_ = c.loopback.Stop()
	}
	if c.capture != nil {
		c.capture.Release()
		c.capture = nil
	}
	if c.loopback != nil {
		c.loopback.Release()
		c.loopback = nil
	}
}

func (c *wasapiCapturer) openLoopbackOn(deviceID string) error {
	c.closeLoopback()
	device, err := c.findRenderDevice(deviceID)
	if err != nil {
		return err
	}
	defer device.Release()
	if err := device.Activate(wca.IID_IAudioClient, wca.CLSCTX_ALL, nil, &c.loopback); err != nil {
		return err
	}
	var format *wca.WAVEFORMATEX
	if err := c.loopback.GetMixFormat(&format); err != nil {
		return err
	}
	c.loopFormat = formatFromWave(format)
	c.loopFIFO.Reset()
	defer ole.CoTaskMemFree(uintptr(unsafe.Pointer(format)))
	if err := c.loopback.Initialize(wca.AUDCLNT_SHAREMODE_SHARED, wca.AUDCLNT_STREAMFLAGS_LOOPBACK, 10_000_000, 0, format, nil); err != nil {
		return err
	}
	if err := c.loopback.GetService(wca.IID_IAudioCaptureClient, &c.capture); err != nil {
		return err
	}
	return c.loopback.Start()
}

func (c *wasapiCapturer) findRenderDevice(deviceID string) (*wca.IMMDevice, error) {
	if deviceID == "" || deviceID == "default" {
		var device *wca.IMMDevice
		err := c.enumerator.GetDefaultAudioEndpoint(wca.ERender, wca.EMultimedia, &device)
		if err != nil {
			err = c.enumerator.GetDefaultAudioEndpoint(wca.ERender, wca.EConsole, &device)
		}
		return device, err
	}
	var collection *wca.IMMDeviceCollection
	if err := c.enumerator.EnumAudioEndpoints(wca.ERender, wca.DEVICE_STATE_ACTIVE, &collection); err != nil {
		return nil, err
	}
	defer collection.Release()
	var count uint32
	_ = collection.GetCount(&count)
	for i := uint32(0); i < count; i++ {
		var device *wca.IMMDevice
		if err := collection.Item(i, &device); err != nil {
			continue
		}
		var id string
		_ = device.GetId(&id)
		if id == deviceID {
			return device, nil
		}
		device.Release()
	}
	return c.findRenderDevice("default")
}

func (c *wasapiCapturer) findCaptureDevice(deviceID string) (*wca.IMMDevice, error) {
	if deviceID == "" || deviceID == "default" {
		var device *wca.IMMDevice
		err := c.enumerator.GetDefaultAudioEndpoint(wca.ECapture, wca.EConsole, &device)
		return device, err
	}
	var collection *wca.IMMDeviceCollection
	if err := c.enumerator.EnumAudioEndpoints(wca.ECapture, wca.DEVICE_STATE_ACTIVE, &collection); err != nil {
		return nil, err
	}
	defer collection.Release()
	var count uint32
	if err := collection.GetCount(&count); err != nil {
		return nil, err
	}
	for i := uint32(0); i < count; i++ {
		var device *wca.IMMDevice
		if err := collection.Item(i, &device); err != nil {
			continue
		}
		var id string
		_ = device.GetId(&id)
		if id == deviceID {
			return device, nil
		}
		device.Release()
	}
	var fallback *wca.IMMDevice
	err := c.enumerator.GetDefaultAudioEndpoint(wca.ECapture, wca.EConsole, &fallback)
	return fallback, err
}

func (c *wasapiCapturer) openMic(deviceID string) error {
	c.closeMic()
	device, err := c.findCaptureDevice(deviceID)
	if err != nil {
		return err
	}
	defer device.Release()
	if err := device.Activate(wca.IID_IAudioClient, wca.CLSCTX_ALL, nil, &c.micClient); err != nil {
		return err
	}
	var format *wca.WAVEFORMATEX
	if err := c.micClient.GetMixFormat(&format); err != nil {
		return err
	}
	c.micFormat = formatFromWave(format)
	defer ole.CoTaskMemFree(uintptr(unsafe.Pointer(format)))
	if err := c.micClient.Initialize(wca.AUDCLNT_SHAREMODE_SHARED, 0, 10_000_000, 0, format, nil); err != nil {
		return err
	}
	if err := c.micClient.GetService(wca.IID_IAudioCaptureClient, &c.micCapture); err != nil {
		return err
	}
	if err := c.micClient.Start(); err != nil {
		return err
	}
	c.micOpen = true
	return nil
}

func (c *wasapiCapturer) closeMic() {
	if c.micClient != nil {
		_ = c.micClient.Stop()
	}
	if c.micCapture != nil {
		c.micCapture.Release()
		c.micCapture = nil
	}
	if c.micClient != nil {
		c.micClient.Release()
		c.micClient = nil
	}
	c.micOpen = false
	c.micFIFO.Reset()
}

func (c *wasapiCapturer) Refresh() ([]mixer.Session, []mixer.Mic, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	sessions, _ := c.listSessions()
	mics, _ := c.listMics()
	return sessions, mics, nil
}

func queryIface(unk *ole.IUnknown, iid *ole.GUID) (uintptr, error) {
	var out uintptr
	hr, _, _ := syscall.Syscall(
		unk.VTable().QueryInterface,
		3,
		uintptr(unsafe.Pointer(unk)),
		uintptr(unsafe.Pointer(iid)),
		uintptr(unsafe.Pointer(&out)),
	)
	if hr != 0 {
		return 0, ole.NewError(hr)
	}
	return out, nil
}

func (c *wasapiCapturer) Outputs() []mixer.Mic {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.listOutputs()
}

func (c *wasapiCapturer) SetOutput(deviceID string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.outputID = deviceID
	return c.openLoopbackOn(deviceID)
}

func (c *wasapiCapturer) listOutputs() []mixer.Mic {
	var collection *wca.IMMDeviceCollection
	if err := c.enumerator.EnumAudioEndpoints(wca.ERender, wca.DEVICE_STATE_ACTIVE, &collection); err != nil {
		return []mixer.Mic{{ID: "default", Name: "Default Output"}}
	}
	defer collection.Release()
	var count uint32
	_ = collection.GetCount(&count)
	out := make([]mixer.Mic, 0, count)
	for i := uint32(0); i < count; i++ {
		var device *wca.IMMDevice
		if err := collection.Item(i, &device); err != nil {
			continue
		}
		var id string
		_ = device.GetId(&id)
		name := deviceFriendlyName(device)
		if name == "" {
			name = "Output"
		}
		out = append(out, mixer.Mic{ID: id, Name: name})
		device.Release()
	}
	if len(out) == 0 {
		out = append(out, mixer.Mic{ID: "default", Name: "Default Output"})
	}
	return out
}

func (c *wasapiCapturer) listSessions() ([]mixer.Session, error) {
	outputs := c.listOutputs()
	var all []mixer.Session
	for _, output := range outputs {
		sessions, err := c.sessionsOn(output.ID, output.Name, len(outputs) > 1)
		if err == nil {
			all = append(all, sessions...)
		}
	}
	return mixer.DedupSessions(all), nil
}

func (c *wasapiCapturer) sessionsOn(deviceID, outputName string, label bool) ([]mixer.Session, error) {
	device, err := c.findRenderDevice(deviceID)
	if err != nil {
		return nil, err
	}
	defer device.Release()
	var manager *wca.IAudioSessionManager2
	if err := device.Activate(wca.IID_IAudioSessionManager2, wca.CLSCTX_ALL, nil, &manager); err != nil {
		return nil, err
	}
	defer manager.Release()
	var enum *wca.IAudioSessionEnumerator
	if err := manager.GetSessionEnumerator(&enum); err != nil {
		return nil, err
	}
	defer enum.Release()
	var count int
	if err := enum.GetCount(&count); err != nil {
		return nil, err
	}
	out := make([]mixer.Session, 0, count)
	for i := 0; i < count; i++ {
		var ctl *wca.IAudioSessionControl
		if err := enum.GetSession(i, &ctl); err != nil {
			continue
		}
		raw, err := queryIface(&ctl.IUnknown, wca.IID_IAudioSessionControl2)
		if err != nil {
			ctl.Release()
			continue
		}
		ctl2 := (*wca.IAudioSessionControl2)(unsafe.Pointer(raw))
		var pid uint32
		_ = ctl2.GetProcessId(&pid)
		var name string
		_ = ctl.GetDisplayName(&name)
		name = mixer.FriendlyProcessName(processImageName(pid), name, int(pid))
		volume := 100
		muted := false
		if volRaw, err := queryIface(&ctl.IUnknown, wca.IID_ISimpleAudioVolume); err == nil {
			vol := (*wca.ISimpleAudioVolume)(unsafe.Pointer(volRaw))
			var level float32
			var mute bool
			_ = vol.GetMasterVolume(&level)
			_ = vol.GetMute(&mute)
			volume = int(level*100 + 0.5)
			muted = mute
			vol.Release()
		}
		if pid != 0 {
			if label && outputName != "" {
				name = name + " · " + outputName
			}
			out = append(out, mixer.Session{PID: int(pid), Name: name, Volume: volume, Muted: muted})
		}
		ctl2.Release()
		ctl.Release()
	}
	return mixer.DedupSessions(out), nil
}

func (c *wasapiCapturer) listMics() ([]mixer.Mic, error) {
	var collection *wca.IMMDeviceCollection
	if err := c.enumerator.EnumAudioEndpoints(wca.ECapture, wca.DEVICE_STATE_ACTIVE, &collection); err != nil {
		return []mixer.Mic{{ID: "default", Name: "Default Microphone"}}, nil
	}
	defer collection.Release()
	var count uint32
	if err := collection.GetCount(&count); err != nil {
		return nil, err
	}
	out := make([]mixer.Mic, 0, count)
	for i := uint32(0); i < count; i++ {
		var device *wca.IMMDevice
		if err := collection.Item(i, &device); err != nil {
			continue
		}
		var id string
		_ = device.GetId(&id)
		name := deviceFriendlyName(device)
		if name == "" {
			name = "Microphone"
		}
		out = append(out, mixer.Mic{ID: id, Name: name})
		device.Release()
	}
	if len(out) == 0 {
		out = append(out, mixer.Mic{ID: "default", Name: "Default Microphone"})
	}
	return out, nil
}

func (c *wasapiCapturer) SetApp(pid int, volume int, muted bool) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	var firstErr error
	for _, output := range c.listOutputs() {
		if err := c.setAppOn(output.ID, pid, volume, muted); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func (c *wasapiCapturer) setAppOn(deviceID string, pid int, volume int, muted bool) error {
	device, err := c.findRenderDevice(deviceID)
	if err != nil {
		return err
	}
	defer device.Release()
	var manager *wca.IAudioSessionManager2
	if err := device.Activate(wca.IID_IAudioSessionManager2, wca.CLSCTX_ALL, nil, &manager); err != nil {
		return err
	}
	defer manager.Release()
	var enum *wca.IAudioSessionEnumerator
	if err := manager.GetSessionEnumerator(&enum); err != nil {
		return err
	}
	defer enum.Release()
	var count int
	_ = enum.GetCount(&count)
	for i := 0; i < count; i++ {
		var ctl *wca.IAudioSessionControl
		if err := enum.GetSession(i, &ctl); err != nil {
			continue
		}
		raw, err := queryIface(&ctl.IUnknown, wca.IID_IAudioSessionControl2)
		if err != nil {
			ctl.Release()
			continue
		}
		ctl2 := (*wca.IAudioSessionControl2)(unsafe.Pointer(raw))
		var got uint32
		_ = ctl2.GetProcessId(&got)
		if int(got) == pid {
			if volRaw, err := queryIface(&ctl.IUnknown, wca.IID_ISimpleAudioVolume); err == nil {
				vol := (*wca.ISimpleAudioVolume)(unsafe.Pointer(volRaw))
				_ = vol.SetMasterVolume(float32(volume)/100, nil)
				_ = vol.SetMute(muted, nil)
				vol.Release()
			}
		}
		ctl2.Release()
		ctl.Release()
	}
	return nil
}

func (c *wasapiCapturer) ReadPCM(captureMic bool, micDevice string, micVolume int) ([]int16, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	desktop, err := readClient(c.capture, c.loopFormat)
	if err != nil && len(desktop) == 0 {
		desktop = nil
	}
	c.loopFIFO.Push(DecodeToCanonical(desktop, c.loopFormat))
	canonical := c.loopFIFO.TakeFrames(CanonicalChunkFrames)
	if !captureMic {
		if c.micOpen {
			c.closeMic()
		}
		return canonical, nil
	}
	if !c.micOpen {
		if err := c.openMic(micDevice); err != nil {
			return canonical, nil
		}
	}
	micRaw, err := readClient(c.micCapture, c.micFormat)
	if err != nil && len(micRaw) == 0 {
		micRaw = nil
	}
	c.micFIFO.Push(DecodeToCanonical(micRaw, c.micFormat))
	mic := c.micFIFO.TakeFrames(CanonicalChunkFrames)
	return MixStereo(canonical, mic, float32(micVolume)/100), nil
}

func readClient(capture *wca.IAudioCaptureClient, format Format) ([]byte, error) {
	if capture == nil {
		return nil, fmt.Errorf("capture client missing")
	}
	var out []byte
	for {
		var packet uint32
		if err := capture.GetNextPacketSize(&packet); err != nil {
			return out, err
		}
		if packet == 0 {
			return out, nil
		}
		var data *byte
		var frames uint32
		var flags uint32
		if err := capture.GetBuffer(&data, &frames, &flags, nil, nil); err != nil {
			return out, err
		}
		width := format.BytesPerFrame()
		if width <= 0 {
			width = 4
		}
		var raw []byte
		if flags&wca.AUDCLNT_BUFFERFLAGS_SILENT == 0 && data != nil && frames > 0 {
			raw = unsafe.Slice(data, int(frames)*width)
		}
		out = append(out, CaptureBytes(raw, int(frames), format, flags)...)
		if err := capture.ReleaseBuffer(frames); err != nil {
			return out, err
		}
	}
}

func formatFromWave(format *wca.WAVEFORMATEX) Format {
	if format == nil {
		return Format{SampleRate: CanonicalRate, Channels: 2, Bits: 32, Float: true}
	}
	out := Format{
		SampleRate: int(format.NSamplesPerSec),
		Channels:   int(format.NChannels),
		Bits:       int(format.WBitsPerSample),
		Float:      format.WFormatTag == 3, // WAVE_FORMAT_IEEE_FLOAT
	}
	if format.WFormatTag == 0xFFFE && format.CbSize >= 22 { // WAVE_FORMAT_EXTENSIBLE
		ext := (*waveFormatExtensible)(unsafe.Pointer(format))
		if ext.SubFormat.Data1 == 3 {
			out.Float = true
		}
		if ext.SubFormat.Data1 == 1 {
			out.Float = false
		}
	}
	if out.SampleRate == 0 {
		out.SampleRate = CanonicalRate
	}
	if out.Channels == 0 {
		out.Channels = 2
	}
	if out.Bits == 0 {
		out.Bits = 16
	}
	return out
}

type waveFormatExtensible struct {
	Format     wca.WAVEFORMATEX
	Samples    uint16
	ChannelMask uint32
	SubFormat  ole.GUID
}

func processImageName(pid uint32) string {
	if pid == 0 {
		return ""
	}
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(handle)
	buf := make([]uint16, 260)
	size := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(handle, 0, &buf[0], &size); err != nil {
		return ""
	}
	return windows.UTF16ToString(buf[:size])
}

func deviceFriendlyName(device *wca.IMMDevice) string {
	var store *wca.IPropertyStore
	if err := device.OpenPropertyStore(wca.STGM_READ, &store); err != nil || store == nil {
		return ""
	}
	defer store.Release()
	var value wca.PROPVARIANT
	key := wca.PKEY_Device_FriendlyName
	if err := store.GetValue(&key, &value); err != nil {
		return ""
	}
	return propVariantString(value)
}

func propVariantString(value wca.PROPVARIANT) string {
	raw := (*[24]byte)(unsafe.Pointer(&value))
	vt := uint16(raw[0]) | uint16(raw[1])<<8
	if vt != 31 { // VT_LPWSTR
		return ""
	}
	ptr := uintptr(0)
	for i := 0; i < 8; i++ {
		ptr |= uintptr(raw[8+i]) << (8 * i)
	}
	if ptr == 0 {
		return ""
	}
	return windows.UTF16PtrToString((*uint16)(unsafe.Pointer(ptr)))
}

func (c *wasapiCapturer) Close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closeMic()
	if c.loopback != nil {
		_ = c.loopback.Stop()
	}
	if c.capture != nil {
		c.capture.Release()
	}
	if c.loopback != nil {
		c.loopback.Release()
	}
	if c.enumerator != nil {
		c.enumerator.Release()
	}
}
