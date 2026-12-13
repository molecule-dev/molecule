ICU_CFLAGS ?= $(shell pkg-config --cflags icu-i18n)
ICU_LIBS ?= $(shell pkg-config --libs icu-i18n)
ICU_NIF = $(MIX_APP_PATH)/priv/molecule_icu.so
ifeq ($(shell uname -s),Darwin)
LDFLAGS += -undefined dynamic_lookup
endif

all: $(ICU_NIF)

$(ICU_NIF): c_src/icu.cpp Makefile
	mkdir -p "$(MIX_APP_PATH)/priv"
	$(CXX) $(CXXFLAGS) -std=c++17 -O2 -Wall -Wextra -fPIC -shared -I"$(ERTS_INCLUDE_DIR)" $(ICU_CFLAGS) $< $(LDFLAGS) $(ICU_LIBS) -o "$@"

clean:
	$(RM) "$(ICU_NIF)"
