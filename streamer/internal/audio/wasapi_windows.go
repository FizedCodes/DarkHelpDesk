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
)

type wasapiCapturer struct {
	mu         sync.Mutex
	enumerator *wca.IMMDeviceEnumerator
	loopback   *wca.IAudioClient
	capture    *wca.IAudioCaptureClient
	micClient  *wca.IAudioClient
	micCapture *wca.IAudioCaptureClient
	micOpen    bool
}

type silentCapturer struct{}

func (silentCapturer) Refresh() ([]mixer.Session, []mixer.Mic, error) {
	return nil, []mixer.Mic{{ID: "default", Name: "Default Microphone"}}, nil
}
func (silentCapturer) SetApp(int, int, bool) error { return nil }
func (silentCapturer) ReadPCM(bool, string, int) ([]int16, error) {
	return make([]int16, 160), nil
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
	var device *wca.IMMDevice
	if err := c.enumerator.GetDefaultAudioEndpoint(wca.ERender, wca.EConsole, &device); err != nil {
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
	defer ole.CoTaskMemFree(uintptr(unsafe.Pointer(format)))
	if err := c.loopback.Initialize(wca.AUDCLNT_SHAREMODE_SHARED, wca.AUDCLNT_STREAMFLAGS_LOOPBACK, 10_000_000, 0, format, nil); err != nil {
		return err
	}
	if err := c.loopback.GetService(wca.IID_IAudioCaptureClient, &c.capture); err != nil {
		return err
	}
	return c.loopback.Start()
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

func (c *wasapiCapturer) listSessions() ([]mixer.Session, error) {
	var device *wca.IMMDevice
	if err := c.enumerator.GetDefaultAudioEndpoint(wca.ERender, wca.EConsole, &device); err != nil {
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
		if name == "" {
			name = fmt.Sprintf("PID %d", pid)
		}
		if pid != 0 {
			out = append(out, mixer.Session{PID: int(pid), Name: name, Volume: volume, Muted: muted})
		}
		ctl2.Release()
		ctl.Release()
	}
	return out, nil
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
		out = append(out, mixer.Mic{ID: id, Name: id})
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
	var device *wca.IMMDevice
	if err := c.enumerator.GetDefaultAudioEndpoint(wca.ERender, wca.EConsole, &device); err != nil {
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
	desktop, err := readClient(c.capture)
	if err != nil {
		desktop = make([]int16, 160)
	}
	if !captureMic {
		if c.micOpen {
			c.closeMic()
		}
		return desktop, nil
	}
	if !c.micOpen {
		if err := c.openMic(micDevice); err != nil {
			return desktop, nil
		}
	}
	mic, err := readClient(c.micCapture)
	if err != nil {
		return desktop, nil
	}
	gain := float32(micVolume) / 100
	n := len(desktop)
	if len(mic) < n {
		n = len(mic)
	}
	for i := 0; i < n; i++ {
		mixed := int32(desktop[i]) + int32(float32(mic[i])*gain)
		if mixed > 32767 {
			mixed = 32767
		}
		if mixed < -32768 {
			mixed = -32768
		}
		desktop[i] = int16(mixed)
	}
	return desktop, nil
}

func readClient(capture *wca.IAudioCaptureClient) ([]int16, error) {
	if capture == nil {
		return nil, fmt.Errorf("capture client missing")
	}
	var packet uint32
	if err := capture.GetNextPacketSize(&packet); err != nil {
		return nil, err
	}
	if packet == 0 {
		return make([]int16, 160), nil
	}
	var data *byte
	var frames uint32
	var flags uint32
	if err := capture.GetBuffer(&data, &frames, &flags, nil, nil); err != nil {
		return nil, err
	}
	defer capture.ReleaseBuffer(frames)
	if frames == 0 || data == nil {
		return make([]int16, 160), nil
	}
	raw := unsafe.Slice((*int16)(unsafe.Pointer(data)), int(frames)*2)
	mono := make([]int16, frames)
	for i := 0; i < int(frames); i++ {
		mono[i] = raw[i*2]
	}
	return mono, nil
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
