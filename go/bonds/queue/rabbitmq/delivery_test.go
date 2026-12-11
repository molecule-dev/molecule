package rabbitmq

import (
	"testing"
	"time"

	amqp "github.com/rabbitmq/amqp091-go"
)

func TestRabbitMQExternalDeliveryMetadata(t *testing.T) {
	stamp := time.Now().UTC().Truncate(time.Second)
	received := delivery{value: amqp.Delivery{DeliveryTag: 123, Body: []byte("go-external text"),
		Headers: amqp.Table{"enabled": true}, Timestamp: stamp, Redelivered: true}}
	message := received.Message()
	if message.ID != "123" || received.Receipt() != "123" || string(message.Body) != `"go-external text"` ||
		message.Attributes["enabled"] != true || received.SentAt() != stamp || received.ReceiveCount() < 2 {
		t.Fatal("external AMQP delivery lost its fallback identity, body, or metadata")
	}
}
