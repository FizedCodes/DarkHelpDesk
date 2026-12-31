package session

import "darkhelpdesk/streamer/internal/protocol"

func protocolPong() protocol.Message {
	return protocol.Message{Type: "pong"}
}
