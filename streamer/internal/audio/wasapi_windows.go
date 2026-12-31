//go:build windows

package audio

import (
	"fmt"
	"os"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/flags"
	"darkhelpdesk/streamer/internal/mixer"
	"darkhelpdesk/streamer/internal/winptr"
	"github.com/go-ole/go-ole"
	"github.com/moutend/go-wca/pkg/wca"
	"golang.org/x/sys/windows"
)

type wasapiCapturer struct {
	mu             sync.Mutex
	enumerator     *wca.IMMDeviceEnumerator
	loopback       *wca.IAudioClient
	capture        *wca.IAudioCaptureClient
	loopFormat     Format
	outputID       string
	micClient      *wca.IAudioClient
	micCapture     *wca.IAudioCaptureClient
	micFormat      Format
	micOpen        bool
	micDevice      string
	loopFIFO       SampleFIFO
	micFIFO        SampleFIFO
	autoMix        []*loopClient
	notify         *wca.IMMNotificationClient
	devicesDirty   bool
	lastMicID      string
	lastOutID      string
	detectedMic    string
	micBoost       bool
	micAGC         bool
	autoDuck       bool
	voiceIsolation bool
	isolationMode  string
	voice          *VoiceProcessor
	isolator       *VoiceIsolator
	rnnoise        *RNNoiseIsolator
	lastMeterAt    int64
	micDetect      MicDetectState
	autoMicLock    bool
	loopResampler  StereoResampler
	micResampler   StereoResampler
	limiter        *Limiter
	lastAttach     map[int]string
}

type silentCapturer struct{}

func (silentCapturer) Refresh() ([]mixer.Session, []mixer.Mic, error) {
	return nil, []mixer.Mic{{ID: "default", Name: "Default Microphone"}}, nil
}
func (silentCapturer) Outputs() []mixer.Mic {
	return []mixer.Mic{{ID: "default", Name: "Default Output"}}
}
func (silentCapturer) SetOutput(string) error       { return nil }
func (silentCapturer) SetMicDevice(string) error    { return nil }
func (silentCapturer) CloseMic()                    {}
func (silentCapturer) SetApp(int, int, bool) error  { return nil }
func (silentCapturer) SetMicBoost(bool)             {}
func (silentCapturer) SetVoiceFX(bool, bool)        {}
func (silentCapturer) SetVoiceIsolation(bool)       {}
func (silentCapturer) SetVoiceIsolationMode(string) {}
func (silentCapturer) Peaks() (int, int)            { return 0, 0 }
func (silentCapturer) DetectedMic() string          { return "" }
func (silentCapturer) ReadPCM(bool, string, int, int, bool) ([]int16, error) {
	return make([]int16, CanonicalRate/50*CanonicalChannels), nil
}
func (silentCapturer) Close() {}

func openWASAPI() (*wasapiCapturer, error) {
	c := &wasapiCapturer{outputID: "auto", micDevice: "auto", micAGC: true, autoDuck: true, voiceIsolation: true, isolationMode: DefaultIsolationMode(), voice: NewVoiceProcessor(), isolator: NewVoiceIsolator(), rnnoise: NewRNNoiseIsolator()}
	if err := wca.CoCreateInstance(wca.CLSID_MMDeviceEnumerator, 0, wca.CLSCTX_ALL, wca.IID_IMMDeviceEnumerator, &c.enumerator); err != nil {
		return nil, err
	}
	c.watchDevices()
	if err := c.openLoopback(); err != nil {
		c.Close()
		return nil, err
	}
	return c, nil
}

func (c *wasapiCapturer) openLoopback() error {
	if c.outputID == "" || c.outputID == "auto" {
		return c.openAutoLoopback()
	}
	return c.openLoopbackOn(c.outputID)
}

func (c *wasapiCapturer) watchDevices() {
	c.notify = wca.NewIMMNotificationClient(wca.IMMNotificationClientCallback{
		OnDefaultDeviceChanged: func(flow wca.EDataFlow, role wca.ERole, pwstrDeviceId string) error {
			c.devicesDirty = true
			diag.Printf("default audio device changed flow=%d id=%s", flow, pwstrDeviceId)
			return nil
		},
		OnDeviceAdded: func(pwstrDeviceId string) error {
			c.devicesDirty = true
			return nil
		},
		OnDeviceRemoved: func(pwstrDeviceId string) error {
			c.devicesDirty = true
			return nil
		},
		OnDeviceStateChanged: func(pwstrDeviceId string, dwNewState uint64) error {
			c.devicesDirty = true
			return nil
		},
	})
	if err := c.enumerator.RegisterEndpointNotificationCallback(c.notify); err != nil {
		diag.Errorf("device notification register failed: %v", err)
	}
}

func (c *wasapiCapturer) closeLoopback() {
	c.closeAutoMix()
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

func (c *wasapiCapturer) closeAutoMix() {
	for _, item := range c.autoMix {
		if item == nil {
			continue
		}
		if item.client != nil {
			_ = item.client.Stop()
		}
		if item.capture != nil {
			item.capture.Release()
		}
		if item.client != nil {
			item.client.Release()
		}
	}
	c.autoMix = nil
}

func (c *wasapiCapturer) openAutoLoopback() error {
	if next, err := openProcessLoopback(); err == nil && next != nil {
		c.closeLoopback()
		c.loopback = next.client
		c.capture = next.capture
		c.loopFormat = next.format
		c.loopFIFO.Reset()
		c.outputID = "auto"
		return nil
	} else if err != nil {
		diag.Printf("process loopback unavailable, mixing active endpoints: %v", err)
	}
	mix, err := c.openActiveEndpointMix()
	if err != nil {
		return err
	}
	c.closeLoopback()
	if len(mix) == 1 && mix[0] != nil {
		c.loopback = mix[0].client
		c.capture = mix[0].capture
		c.loopFormat = mix[0].format
		c.loopFIFO.Reset()
		c.outputID = "auto"
		diag.Printf("audio mode=default-endpoint fallback")
		return nil
	}
	c.autoMix = mix
	c.loopFIFO.Reset()
	c.outputID = "auto"
	diag.Printf("audio mode=multi-endpoint mix endpoints=%d", len(mix))
	return nil
}

func (c *wasapiCapturer) openActiveEndpointMix() ([]*loopClient, error) {
	outputs := SelectFallbackOutputs(c.listOutputs())
	if len(outputs) == 0 {
		client, err := c.openLoopClient("default")
		if err != nil {
			return nil, err
		}
		return []*loopClient{client}, nil
	}
	mix := make([]*loopClient, 0, len(outputs))
	var firstErr error
	for _, output := range outputs {
		client, err := c.openLoopClient(output.ID)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			diag.Errorf("endpoint loopback failed id=%s: %v", output.ID, err)
			continue
		}
		mix = append(mix, client)
	}
	if len(mix) == 0 {
		if firstErr != nil {
			return nil, firstErr
		}
		return nil, fmt.Errorf("no active render endpoints")
	}
	return mix, nil
}

type loopClient struct {
	client    *wca.IAudioClient
	capture   *wca.IAudioCaptureClient
	format    Format
	fifo      SampleFIFO
	resampler StereoResampler
}

func (c *wasapiCapturer) openLoopbackOn(deviceID string) error {
	next, err := c.openLoopClient(deviceID)
	if err != nil {
		return err
	}
	c.closeLoopback()
	c.loopback = next.client
	c.capture = next.capture
	c.loopFormat = next.format
	c.loopFIFO.Reset()
	c.outputID = deviceID
	diag.Printf("audio mode=single-endpoint id=%s", deviceID)
	return nil
}

func (c *wasapiCapturer) openLoopClient(deviceID string) (*loopClient, error) {
	device, err := c.findRenderDevice(deviceID)
	if err != nil {
		return nil, err
	}
	defer device.Release()
	out := &loopClient{}
	if err := device.Activate(wca.IID_IAudioClient, wca.CLSCTX_ALL, nil, &out.client); err != nil {
		return nil, err
	}
	var format *wca.WAVEFORMATEX
	if err := out.client.GetMixFormat(&format); err != nil {
		out.client.Release()
		return nil, err
	}
	out.format = formatFromWave(format)
	defer ole.CoTaskMemFree(uintptr(unsafe.Pointer(format)))
	if err := out.client.Initialize(wca.AUDCLNT_SHAREMODE_SHARED, wca.AUDCLNT_STREAMFLAGS_LOOPBACK, 10_000_000, 0, format, nil); err != nil {
		out.client.Release()
		return nil, err
	}
	if err := out.client.GetService(wca.IID_IAudioCaptureClient, &out.capture); err != nil {
		out.client.Release()
		return nil, err
	}
	if err := out.client.Start(); err != nil {
		out.capture.Release()
		out.client.Release()
		return nil, err
	}
	return out, nil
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
	c.micFIFO.Reset()
	if deviceID == "" || deviceID == "auto" || deviceID == "default" {
		deviceID = "default"
	}
	device, err := c.findCaptureDevice(deviceID)
	if err != nil {
		return err
	}
	defer device.Release()
	var client *wca.IAudioClient
	if err := device.Activate(wca.IID_IAudioClient, wca.CLSCTX_ALL, nil, &client); err != nil {
		return err
	}
	var format *wca.WAVEFORMATEX
	if err := client.GetMixFormat(&format); err != nil {
		client.Release()
		return err
	}
	parsed := formatFromWave(format)
	defer ole.CoTaskMemFree(uintptr(unsafe.Pointer(format)))
	if err := client.Initialize(wca.AUDCLNT_SHAREMODE_SHARED, 0, 10_000_000, 0, format, nil); err != nil {
		client.Release()
		return err
	}
	var capture *wca.IAudioCaptureClient
	if err := client.GetService(wca.IID_IAudioCaptureClient, &capture); err != nil {
		client.Release()
		return err
	}
	if err := client.Start(); err != nil {
		capture.Release()
		client.Release()
		return err
	}
	c.closeMic()
	c.micFIFO.Reset()
	c.micClient = client
	c.micCapture = capture
	c.micFormat = parsed
	c.micOpen = true
	if c.micDevice == "" {
		c.micDevice = deviceID
	}
	var openedID string
	_ = device.GetId(&openedID)
	c.lastMicID = openedID
	diag.Printf("mic opened device=%s", openedID)
	return nil
}

func (c *wasapiCapturer) followDefaultDevices(micDevice string) {
	if c.devicesDirty {
		c.devicesDirty = false
		if c.outputID == "auto" && len(c.autoMix) > 0 {
			if mix, err := c.openActiveEndpointMix(); err == nil {
				c.closeAutoMix()
				c.autoMix = mix
			}
		}
	}
	if c.outputID == "default" {
		if id := c.defaultRenderID(); id != "" && id != c.lastOutID {
			if err := c.openLoopbackOn("default"); err == nil {
				c.lastOutID = id
			}
		}
	}
	if !c.micOpen {
		return
	}
	if !ShouldFollowDefaultMic(micDevice, c.autoMicLock) {
		return
	}
	if id := c.defaultCaptureID(); id != "" && id != c.lastMicID {
		_ = c.openMic("auto")
	}
}

func (c *wasapiCapturer) defaultRenderID() string {
	device, err := c.findRenderDevice("default")
	if err != nil || device == nil {
		return ""
	}
	defer device.Release()
	var id string
	_ = device.GetId(&id)
	return id
}

func (c *wasapiCapturer) defaultCaptureID() string {
	device, err := c.findCaptureDevice("default")
	if err != nil || device == nil {
		return ""
	}
	defer device.Release()
	var id string
	_ = device.GetId(&id)
	return id
}

func (c *wasapiCapturer) closeMic() {
	wasOpen := c.micOpen || c.micClient != nil || c.micCapture != nil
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
	if wasOpen {
		diag.Printf("mic closed device=%s", c.lastMicID)
	}
}

func (c *wasapiCapturer) CloseMic() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.micOpen {
		c.closeMic()
	}
	c.autoMicLock = false
}

func (c *wasapiCapturer) Refresh() ([]mixer.Session, []mixer.Mic, error) {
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
	return c.listOutputs()
}

func (c *wasapiCapturer) outputActive(deviceID string) bool {
	if c.outputID != deviceID {
		return false
	}
	if deviceID == "auto" {
		return c.loopback != nil || len(c.autoMix) > 0
	}
	return c.loopback != nil
}

func (c *wasapiCapturer) SetOutput(deviceID string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if deviceID == "" {
		deviceID = "auto"
	}
	if c.outputActive(deviceID) {
		return nil
	}
	if deviceID == "auto" {
		if err := c.openAutoLoopback(); err != nil {
			return err
		}
		c.outputID = "auto"
		return nil
	}
	return c.openLoopbackOn(deviceID)
}

func normalizeMicDevice(deviceID string) string {
	if deviceID == "" {
		return "auto"
	}
	return deviceID
}

func (c *wasapiCapturer) SetMicDevice(deviceID string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	deviceID = normalizeMicDevice(deviceID)
	same := deviceID == c.micDevice || ((deviceID == "auto" || deviceID == "default") && (c.micDevice == "auto" || c.micDevice == "default" || c.micDevice == ""))
	c.micDevice = deviceID
	if !c.micOpen || same {
		return nil
	}
	return c.openMic(deviceID)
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
		sessions, err := c.sessionsOn(output.ID, output.Name)
		if err != nil {
			diag.Printf("session enum failed endpoint=%s: %v", output.Name, err)
			continue
		}
		all = append(all, sessions...)
	}
	if flags.Current().MixerSessions {
		return groupListedSessions(all), nil
	}
	return mixer.DedupSessions(all), nil
}

func groupListedSessions(sessions []mixer.Session) []mixer.Session {
	nodes := make([]mixer.SessionNode, 0, len(sessions))
	procs := mixer.SnapshotProcesses()
	for _, session := range sessions {
		parent := 0
		if proc, ok := procs[session.PID]; ok {
			parent = proc.ParentPID
			if session.Exe == "" {
				session.Exe = proc.Exe
			}
		}
		nodes = append(nodes, mixer.SessionNode{
			PID:       session.PID,
			ParentPID: parent,
			Name:      session.Name,
			Volume:    session.Volume,
			Muted:     session.Muted,
			Output:    session.Output,
			Exe:       session.Exe,
		})
	}
	return mixer.GroupSessionsByApp(nodes, procs)
}

func (c *wasapiCapturer) sessionsOn(deviceID, outputName string) ([]mixer.Session, error) {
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
	selfPID := os.Getpid()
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
		ctl2 := (*wca.IAudioSessionControl2)(winptr.FromUintptr(raw))
		systemSounds := ctl2.IsSystemSoundsSession() == nil
		var pid uint32
		_ = ctl2.GetProcessId(&pid)
		image := processImageName(pid)
		if image == "" {
			var instance string
			if err := ctl2.GetSessionInstanceIdentifier(&instance); err == nil {
				image = mixer.ProcessImageFromSessionInstance(instance)
			}
		}
		var display string
		_ = ctl.GetDisplayName(&display)
		name := mixer.FriendlyProcessName(image, display, int(pid))
		volume := 100
		muted := false
		if volRaw, err := queryIface(&ctl.IUnknown, wca.IID_ISimpleAudioVolume); err == nil {
			vol := (*wca.ISimpleAudioVolume)(winptr.FromUintptr(volRaw))
			var level float32
			var mute bool
			_ = vol.GetMasterVolume(&level)
			_ = vol.GetMute(&mute)
			volume = int(level*100 + 0.5)
			muted = mute
			vol.Release()
		}
		sessionPID := mixer.SessionPID(int(pid), name)
		if !mixer.HiddenMixerProcess(int(pid), image, selfPID, systemSounds) && sessionPID != 0 {
			var instance string
			_ = ctl2.GetSessionInstanceIdentifier(&instance)
			out = append(out, mixer.Session{PID: sessionPID, Name: name, Volume: volume, Muted: muted, Output: outputName, Exe: image})
			_ = instance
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
	matched := 0
	for _, output := range c.listOutputs() {
		n, err := c.setAppOn(output.ID, pid, volume, muted)
		matched += n
		if err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if flags.Current().MixerSessions && matched == 0 {
		if firstErr != nil {
			return firstErr
		}
		return fmt.Errorf("couldn't attach")
	}
	return firstErr
}

func (c *wasapiCapturer) setAppOn(deviceID string, pid int, volume int, muted bool) (int, error) {
	device, err := c.findRenderDevice(deviceID)
	if err != nil {
		return 0, err
	}
	defer device.Release()
	var manager *wca.IAudioSessionManager2
	if err := device.Activate(wca.IID_IAudioSessionManager2, wca.CLSCTX_ALL, nil, &manager); err != nil {
		return 0, err
	}
	defer manager.Release()
	var enum *wca.IAudioSessionEnumerator
	if err := manager.GetSessionEnumerator(&enum); err != nil {
		return 0, err
	}
	defer enum.Release()
	var count int
	_ = enum.GetCount(&count)
	matched := 0
	procs := mixer.SnapshotProcesses()
	row := mixer.Session{PID: pid}
	for _, session := range c.mixerSessionsHint() {
		if session.PID == pid {
			row = session
			break
		}
	}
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
		ctl2 := (*wca.IAudioSessionControl2)(winptr.FromUintptr(raw))
		var got uint32
		_ = ctl2.GetProcessId(&got)
		image := processImageName(got)
		var instance string
		if err := ctl2.GetSessionInstanceIdentifier(&instance); err == nil && image == "" {
			image = mixer.ProcessImageFromSessionInstance(instance)
		}
		var display string
		_ = ctl.GetDisplayName(&display)
		name := mixer.FriendlyProcessName(image, display, int(got))
		match := mixer.SessionPID(int(got), name) == pid || int(got) == pid
		if flags.Current().MixerSessions {
			match = match || mixer.SessionMatchesGroup(row, int(got), image, instance, procs)
		}
		if match {
			if volRaw, err := queryIface(&ctl.IUnknown, wca.IID_ISimpleAudioVolume); err == nil {
				vol := (*wca.ISimpleAudioVolume)(winptr.FromUintptr(volRaw))
				_ = vol.SetMasterVolume(float32(volume)/100, nil)
				_ = vol.SetMute(muted, nil)
				vol.Release()
				matched++
			}
		}
		ctl2.Release()
		ctl.Release()
	}
	return matched, nil
}

func (c *wasapiCapturer) mixerSessionsHint() []mixer.Session {
	sessions, err := c.listSessions()
	if err != nil {
		return nil
	}
	return sessions
}

func (c *wasapiCapturer) DetectedMic() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.detectedMic
}

func (c *wasapiCapturer) SetMicBoost(boost bool) {
	c.mu.Lock()
	c.micBoost = boost
	c.mu.Unlock()
}

func (c *wasapiCapturer) SetVoiceFX(agc bool, duck bool) {
	c.mu.Lock()
	c.micAGC = agc
	c.autoDuck = duck
	c.mu.Unlock()
}

func (c *wasapiCapturer) SetVoiceIsolation(enabled bool) {
	c.mu.Lock()
	c.voiceIsolation = enabled
	if c.isolator == nil {
		c.isolator = NewVoiceIsolator()
	}
	c.mu.Unlock()
}

func (c *wasapiCapturer) SetVoiceIsolationMode(mode string) {
	c.mu.Lock()
	c.isolationMode = NormalizeIsolationMode(mode)
	if c.isolationMode == IsolationStrong && c.rnnoise == nil {
		c.rnnoise = NewRNNoiseIsolator()
	}
	c.mu.Unlock()
}

func (c *wasapiCapturer) Peaks() (int, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.voice == nil {
		return 0, 0
	}
	return c.voice.Peaks()
}

func (c *wasapiCapturer) ReadPCM(captureMic bool, micDevice string, micVolume int, master int, muted bool) ([]int16, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.followDefaultDevices(micDevice)
	if captureMic {
		c.followActiveMic(micDevice)
	}
	var canonical []int16
	if len(c.autoMix) > 0 {
		parts := make([][]int16, 0, len(c.autoMix))
		for _, item := range c.autoMix {
			raw, err := readClient(item.capture, item.format)
			if err != nil && len(raw) == 0 {
				raw = nil
			}
			item.fifo.EnableConceal(flags.Current().AudioJitter)
			if flags.Current().AudioJitter {
				item.fifo.Push(DecodeToCanonicalStateful(raw, item.format, &item.resampler))
			} else {
				item.fifo.Push(DecodeToCanonical(raw, item.format))
			}
			parts = append(parts, item.fifo.TakeFrames(CanonicalChunkFrames))
		}
		canonical = ApplyDesktopGain(MixCanonical(parts...), master, muted)
	} else {
		desktop, err := readClient(c.capture, c.loopFormat)
		if err != nil && len(desktop) == 0 {
			desktop = nil
		}
		c.loopFIFO.EnableConceal(flags.Current().AudioJitter)
		if flags.Current().AudioJitter {
			c.loopFIFO.Push(DecodeToCanonicalStateful(desktop, c.loopFormat, &c.loopResampler))
		} else {
			c.loopFIFO.Push(DecodeToCanonical(desktop, c.loopFormat))
		}
		canonical = ApplyDesktopGain(c.loopFIFO.TakeFrames(CanonicalChunkFrames), master, muted)
	}
	if c.voice == nil {
		c.voice = NewVoiceProcessor()
	}
	if !captureMic {
		if c.micOpen {
			c.closeMic()
		}
		c.autoMicLock = false
		c.voice.desktopPk = peakAbs(canonical)
		c.voice.micPk = 0
		return MixVoiceAndDesktop(canonical, nil), nil
	}
	if !c.micOpen {
		if err := c.openMic(micDevice); err != nil {
			c.voice.desktopPk = peakAbs(canonical)
			return MixVoiceAndDesktop(canonical, nil), nil
		}
	}
	micRaw, err := readClient(c.micCapture, c.micFormat)
	if err != nil && len(micRaw) == 0 {
		micRaw = nil
	}
	c.micFIFO.EnableConceal(flags.Current().AudioJitter)
	if flags.Current().AudioJitter {
		c.micFIFO.Push(DecodeToCanonicalStateful(micRaw, c.micFormat, &c.micResampler))
	} else {
		c.micFIFO.Push(DecodeToCanonical(micRaw, c.micFormat))
	}
	mic := c.micFIFO.TakeFrames(CanonicalChunkFrames)
	if c.isolator == nil {
		c.isolator = NewVoiceIsolator()
	}
	mic = c.isolator.Highpass(mic)
	processed := c.voice.ProcessMic(mic, micVolume, c.micBoost || micVolume > 100, c.micAGC)
	if c.voiceIsolation {
		var used string
		processed, used, c.rnnoise = ApplyVoiceIsolation(c.isolator, c.rnnoise, processed, c.isolationMode)
		_ = used
	}
	processed = c.voice.ApplyGate(processed)
	ducked := c.voice.DuckDesktop(canonical, c.autoDuck)
	return MixVoiceAndDesktop(ducked, processed), nil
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
	header := unsafe.Slice((*byte)(unsafe.Pointer(format)), 18)
	size := 18
	cbSize := int(header[16]) | int(header[17])<<8
	if cbSize > 0 {
		size = 18 + cbSize
	}
	if size < 40 && format.WFormatTag == 0xFFFE {
		size = 40
	}
	raw := unsafe.Slice((*byte)(unsafe.Pointer(format)), size)
	return ParseWaveFormat(raw)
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
	defer propVariantClear(&value)
	return propVariantString(value)
}

func propVariantClear(value *wca.PROPVARIANT) {
	if value == nil {
		return
	}
	proc := windows.NewLazySystemDLL("ole32.dll").NewProc("PropVariantClear")
	if proc.Find() == nil {
		_, _, _ = proc.Call(uintptr(unsafe.Pointer(value)))
	}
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
	return windows.UTF16PtrToString((*uint16)(winptr.FromUintptr(ptr)))
}

func (c *wasapiCapturer) followActiveMic(micDevice string) {
	if micDevice != "" && micDevice != "auto" {
		c.detectedMic = ""
		c.micDetect = MicDetectState{}
		c.autoMicLock = false
		return
	}
	now := time.Now().UnixMilli()
	if c.lastMeterAt != 0 && now-c.lastMeterAt < 1000 {
		return
	}
	c.lastMeterAt = now
	peaks := c.capturePeaks()
	currentPeak := float32(0)
	for _, peak := range peaks {
		if peak.ID == c.lastMicID {
			currentPeak = peak.Peak
			if c.detectedMic == "" {
				c.detectedMic = peak.Name
			}
			break
		}
	}
	nextID, nextName, state := SelectActiveMic(c.lastMicID, currentPeak, peaks, c.micDetect)
	c.micDetect = state
	if nextID == "" {
		return
	}
	if err := c.openMic(nextID); err != nil {
		diag.Errorf("auto mic switch failed device=%s: %v", nextID, err)
		return
	}
	c.detectedMic = nextName
	c.autoMicLock = true
	diag.Printf("auto mic switched device=%s name=%s", nextID, nextName)
}

func (c *wasapiCapturer) capturePeaks() []MicPeak {
	mics, err := c.listMics()
	if err != nil {
		return nil
	}
	out := make([]MicPeak, 0, len(mics))
	for _, mic := range mics {
		peak, err := c.endpointPeak(mic.ID)
		if err != nil {
			continue
		}
		out = append(out, MicPeak{ID: mic.ID, Name: mic.Name, Peak: peak})
	}
	return out
}

func (c *wasapiCapturer) endpointPeak(deviceID string) (float32, error) {
	device, err := c.findCaptureDevice(deviceID)
	if err != nil {
		return 0, err
	}
	defer device.Release()
	var meter *wca.IAudioMeterInformation
	if err := device.Activate(wca.IID_IAudioMeterInformation, wca.CLSCTX_ALL, nil, &meter); err != nil {
		return 0, err
	}
	defer meter.Release()
	var peak float32
	if err := meter.GetPeakValue(&peak); err != nil {
		return 0, err
	}
	return peak, nil
}

func (c *wasapiCapturer) AudioCounters() (int, int, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	underruns := c.loopFIFO.Underruns + c.micFIFO.Underruns
	concealed := c.loopFIFO.Concealed + c.micFIFO.Concealed
	buffered := c.loopFIFO.Len() + c.micFIFO.Len()
	for _, item := range c.autoMix {
		if item == nil {
			continue
		}
		underruns += item.fifo.Underruns
		concealed += item.fifo.Concealed
		buffered += item.fifo.Len()
	}
	bufferMs := 0
	if CanonicalRate > 0 {
		bufferMs = buffered / CanonicalChannels * 1000 / CanonicalRate
	}
	return underruns, concealed, bufferMs
}

func (c *wasapiCapturer) Close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closeMic()
	c.closeLoopback()
	if c.notify != nil && c.enumerator != nil {
		_ = c.enumerator.UnregisterEndpointNotificationCallback(c.notify)
		c.notify = nil
	}
	if c.enumerator != nil {
		c.enumerator.Release()
		c.enumerator = nil
	}
}
